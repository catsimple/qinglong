import './loaders/nodeCompat';
import 'reflect-metadata';
import OpenService from './services/open';
import { Container } from 'typedi';
import LoggerInstance from './loaders/logger';
import fs from 'fs';
import config from './config';
import path from 'path';
import os from 'os';
import { writeFileWithLock } from './shared/utils';

const tokenFile = path.join(config.configPath, 'token.json');

async function getToken() {
  try {
    Container.set('logger', LoggerInstance);
    const openService = Container.get(OpenService);
    const appToken = await openService.generateSystemToken();
    await writeFile({
      value: appToken.value,
      expiration: appToken.expiration,
    });
    console.log(appToken.value);
    process.exit(0);
  } catch (error) {
    console.log(error);
    process.exit(1);
  }
}

async function writeFile(data: any) {
  await writeFileWithLock(tokenFile, `${JSON.stringify(data)}${os.EOL}`);
}

getToken();
