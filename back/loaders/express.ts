import express, { Request, Response, NextFunction, Application } from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import routes from '../api';
import config from '../config';
import { UnauthorizedError, expressjwt } from 'express-jwt';
import { getPlatform, getToken } from '../config/util';
import rewrite from 'express-urlrewrite';
import * as Sentry from '@sentry/node';
import { errors } from 'celebrate';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { serveEnv } from '../config/serverEnv';
import Logger from './logger';
import { IKeyvStore, shareStore } from '../shared/store';
import { isInitializedAuthInfo } from '../shared/auth';
import { AppModel } from '../data/open';

const OPEN_AUTH_REFRESH_COOLDOWN_MS = 1000;

export default ({ app }: { app: Application }) => {
  let lastOpenAppsRefreshAt = 0;
  let openAppsRefreshInFlight: Promise<void> | null = null;

  const findAuthorizedOpenApp = (
    apps: IKeyvStore['apps'] | undefined,
    headerToken: string,
    requestPath: string,
  ) => {
    if (!headerToken || !apps?.length) {
      return undefined;
    }
    const doc = apps.find((x) =>
      x.tokens?.find((y) => y.value === headerToken),
    );
    if (!doc?.tokens?.length) {
      return undefined;
    }
    const currentToken = doc.tokens.find((x) => x.value === headerToken);
    const keyMatch = requestPath.match(/\/open\/([a-z]+)\/*/);
    const key = keyMatch && keyMatch[1];
    if (
      key &&
      doc.scopes?.includes(key as any) &&
      currentToken &&
      currentToken.expiration >= Math.round(Date.now() / 1000)
    ) {
      return doc;
    }
    return undefined;
  };

  const refreshOpenApps = async () => {
    if (openAppsRefreshInFlight) {
      return openAppsRefreshInFlight;
    }
    if (Date.now() - lastOpenAppsRefreshAt < OPEN_AUTH_REFRESH_COOLDOWN_MS) {
      return;
    }
    const refreshPromise = (async () => {
      try {
        const docs = await AppModel.findAll();
        const freshApps = docs.map((x) =>
          x.get({ plain: true }),
        ) as IKeyvStore['apps'];
        if (freshApps.length) {
          await shareStore.updateApps(freshApps);
        }
        lastOpenAppsRefreshAt = Date.now();
      } catch (error) {
        Logger.error('[open auth] refresh apps failed: %o', error);
      }
    })().finally(() => {
      openAppsRefreshInFlight = null;
    });
    openAppsRefreshInFlight = refreshPromise;
    return refreshPromise;
  };

  app.set('trust proxy', 'loopback');
  app.use(cors());
  app.get(`${config.api.prefix}/env.js`, serveEnv);
  app.use(`${config.api.prefix}/static`, express.static(config.uploadPath));

  app.use(
    '/api/public',
    createProxyMiddleware({
      target: `http://0.0.0.0:${config.publicPort}/api`,
      changeOrigin: true,
      pathRewrite: { '/api/public': '' },
      logger: Logger,
    }),
  );

  app.use(bodyParser.json({ limit: '50mb' }));
  app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

  app.use(
    expressjwt({
      secret: config.secret,
      algorithms: ['HS384'],
    }).unless({
      path: [...config.apiWhiteList, /^\/open\//],
    }),
  );

  app.use((req: Request, res, next) => {
    if (!req.headers) {
      req.platform = 'desktop';
    } else {
      const platform = getPlatform(req.headers['user-agent'] || '');
      req.platform = platform;
    }
    return next();
  });

  app.use(async (req, res, next) => {
    const headerToken = getToken(req);
    if (req.path.startsWith('/open/')) {
      let apps = await shareStore.getApps();
      if (findAuthorizedOpenApp(apps, headerToken, req.path)) {
        return next();
      }
      // token may have been refreshed by the standalone token.js process;
      // reload apps from DB instead of relying on the stale in-memory cache
      await refreshOpenApps();
      apps = await shareStore.getApps();
      if (findAuthorizedOpenApp(apps, headerToken, req.path)) {
        return next();
      }
    }

    const originPath = `${req.baseUrl}${req.path === '/' ? '' : req.path}`;
    if (
      !headerToken &&
      originPath &&
      config.apiWhiteList.includes(originPath)
    ) {
      return next();
    }

    const authInfo = await shareStore.getAuthInfo();
    if (authInfo && headerToken) {
      const { token = '', tokens = {} } = authInfo;
      if (headerToken === token || tokens[req.platform] === headerToken) {
        return next();
      }
    }

    const errorCode = headerToken ? 'invalid_token' : 'credentials_required';
    const errorMessage = headerToken
      ? 'jwt malformed'
      : 'No authorization token was found';
    const err = new UnauthorizedError(errorCode, { message: errorMessage });
    next(err);
  });

  app.use(async (req, res, next) => {
    const originPath = `${req.baseUrl}${req.path === '/' ? '' : req.path}`;
    if (
      ![
        '/api/user/init',
        '/api/user/notification/init',
        '/open/user/init',
        '/open/user/notification/init',
      ].includes(originPath)
    ) {
      return next();
    }
    const authInfo =
      (await shareStore.getAuthInfo()) || ({} as IKeyvStore['authInfo']);
    if (isInitializedAuthInfo(authInfo)) {
      return res.send({ code: 450, message: '未知错误' });
    } else {
      return next();
    }
  });

  app.use(rewrite('/open/*', '/api/$1'));
  app.use(config.api.prefix, routes());

  app.use((req, res, next) => {
    const err: any = new Error('Not Found');
    err['status'] = 404;
    next(err);
  });

  app.use(errors());

  Sentry.setupExpressErrorHandler(app);

  app.use(
    (
      err: Error & { status: number },
      req: Request,
      res: Response,
      next: NextFunction,
    ) => {
      if (err.name === 'UnauthorizedError') {
        return res
          .status(err.status)
          .send({ code: 401, message: err.message })
          .end();
      }
      return next(err);
    },
  );

  app.use(
    (
      err: Error & { errors: any[] },
      req: Request,
      res: Response,
      next: NextFunction,
    ) => {
      if (err.name.includes('Sequelize')) {
        return res
          .status(500)
          .send({
            code: 400,
            message: `${err.name} ${err.message}`,
            validation: err.errors,
          })
          .end();
      }
      return next(err);
    },
  );

  app.use(
    (
      err: Error & { status: number },
      req: Request,
      res: Response,
      next: NextFunction,
    ) => {
      res.status(err.status || 500);
      res.json({
        code: err.status || 500,
        message: err.message,
      });
    },
  );
};
