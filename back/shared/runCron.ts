import { spawn } from 'cross-spawn';
import taskLimit from './pLimit';
import Logger from '../loaders/logger';
import { ICron } from '../protos/cron';

interface IRunCronOptions {
  manual?: boolean;
}

export function runCron(
  cmd: string,
  cron: ICron,
  options: IRunCronOptions = {},
): Promise<number | void> {
  const runTask = (): Promise<any> => {
    return new Promise((resolve: any) => {
      let settled = false;
      const finish = (payload: any) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(payload);
      };
      let queuedRemoved = false;
      const cleanupQueued = () => {
        if (!options.manual && !queuedRemoved) {
          queuedRemoved = true;
          taskLimit.removeQueuedCron(cron.id);
        }
      };

      Logger.info(
        `[schedule][start run cron] params ${JSON.stringify({
          ...cron,
          command: cmd,
        })}`,
      );
      let cp: ReturnType<typeof spawn>;
      try {
        cp = spawn(cmd, { shell: '/bin/bash' });
      } catch (err) {
        Logger.error(
          '[schedule][run cron spawn error] command: %s, error: %j',
          cmd,
          err,
        );
        cleanupQueued();
        finish({ ...cron, command: cmd, code: null, error: String(err) });
        return;
      }

      // 消费 stdout，避免子进程输出较多时因 pipe 缓冲写满而阻塞
      cp.stdout?.resume();

      cp.stderr?.on('data', (data) => {
        Logger.info(
          '[schedule][run cron stderr] command: %s, stderr: %j',
          cmd,
          data.toString(),
        );
      });
      cp.on('error', (err) => {
        Logger.error(
          '[schedule][run cron spawn error] command: %s, error: %j',
          cmd,
          err,
        );
        cleanupQueued();
        finish({ ...cron, command: cmd, pid: cp.pid, code: null, error: err.message });
      });

      cp.on('exit', (code) => {
        cleanupQueued();
        Logger.info(
          '[schedule][run cron finished] params: %s, exitCode: %j',
          JSON.stringify({
            ...cron,
            command: cmd,
          }),
          code,
        );
        finish({ ...cron, command: cmd, pid: cp.pid, code });
      });
    });
  };

  if (options.manual) {
    return taskLimit.manualRunWithCronLimit<any>(runTask);
  }
  return taskLimit.runWithCronLimit<any>(cron, runTask);
}
