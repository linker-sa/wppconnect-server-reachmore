/*
 * Copyright 2021 WPPConnect Team
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { defaultLogger } from '@wppconnect-team/wppconnect';
import cors from 'cors';
import express, { Express, NextFunction, Router } from 'express';
import boolParser from 'express-query-boolean';
import rateLimit from 'express-rate-limit';
import { createServer } from 'http';
import mergeDeep from 'merge-deep';
import process from 'process';
import { Server as Socket } from 'socket.io';
import { Logger } from 'winston';

import { version } from '../package.json';
import config from './config';
import { managerRoutes } from './manager/routes';
import { installManagerSocket } from './manager/socket';
import { installManagerStatic } from './manager/static';
import { convert } from './mapper/index';
import routes from './routes';
import { ServerOptions } from './types/ServerOptions';
import {
  createFolders,
  setMaxListners,
  startAllSessions,
} from './util/functions';
import { installGracefulShutdown } from './util/gracefulShutdown';
import { createLogger } from './util/logger';
import { startResourceMonitor } from './util/resourceMonitor';
import { PUBLIC_DEFAULT_SECRETS } from './util/secret';
import { startSessionRecycler } from './util/sessionRecycler';
import { clientsArray } from './util/sessionUtil';

export const logger = createLogger(config.log);

export function initServer(serverOptions: Partial<ServerOptions>): {
  app: Express;
  routes: Router;
  logger: Logger;
} {
  if (typeof serverOptions !== 'object') {
    serverOptions = {};
  }

  serverOptions = mergeDeep({}, config, serverOptions);
  if (
    !serverOptions.secretKey ||
    PUBLIC_DEFAULT_SECRETS.includes(serverOptions.secretKey)
  ) {
    throw new Error(
      'SECRET_KEY is unset or a public sample value; refusing to start'
    );
  }
  defaultLogger.level = serverOptions?.log?.level
    ? serverOptions.log.level
    : 'silly';

  setMaxListners(serverOptions as ServerOptions);

  const app = express();
  const PORT = process.env.PORT || serverOptions.port;

  app.disable('x-powered-by');
  // Railway terminates TLS in front of us; without this every client shares one rate-limit bucket.
  app.set('trust proxy', 1);
  // Our backend calls this server-to-server. Browsers get CORS only for listed origins.
  const corsOrigins = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (corsOrigins.length) app.use(cors({ origin: corsOrigins }));
  // Count only auth failures, so a brute-forcer is cut off but normal traffic is not.
  app.use(
    rateLimit({
      windowMs: 60_000,
      limit: 100,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      requestWasSuccessful: (_req, res) =>
        res.statusCode !== 401 && res.statusCode !== 403,
      skipSuccessfulRequests: true,
      handler: (_req, res) =>
        res
          .status(429)
          .json({ message: 'Too many requests. Try again later.' }),
    })
  );
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));
  app.use(boolParser());

  if (config?.aws_s3?.access_key_id && config?.aws_s3?.secret_key) {
    process.env['AWS_ACCESS_KEY_ID'] = config.aws_s3.access_key_id;
    process.env['AWS_SECRET_ACCESS_KEY'] = config.aws_s3.secret_key;
  }

  // Add request options
  app.use((req: any, res: any, next: NextFunction) => {
    req.serverOptions = serverOptions;
    req.logger = logger;
    req.io = io as any;

    const oldSend = res.send;

    res.send = async function (data: any) {
      const content = req.headers['content-type'];
      if (content == 'application/json') {
        data = JSON.parse(data);
        if (!data.session) data.session = req.client ? req.client.session : '';
        if (data.mapper && req.serverOptions.mapper.enable) {
          data.response = await convert(
            req.serverOptions.mapper.prefix,
            data.response,
            data.mapper
          );
          delete data.mapper;
        }
      }
      res.send = oldSend;
      return res.send(data);
    };
    next();
  });

  app.use('/api/manager', managerRoutes);
  installManagerStatic(app);
  app.use(routes);

  createFolders();
  const http = createServer(app);
  const io = new Socket(http, {
    cors: { origin: corsOrigins },
  });

  installManagerSocket(io, serverOptions.secretKey!);
  io.on('connection', (sock) => {
    logger.info(`ID: ${sock.id} entrou`);

    sock.on('disconnect', () => {
      logger.info(`ID: ${sock.id} saiu`);
    });
  });

  http.listen(PORT, () => {
    logger.info(`Server is running on port: ${PORT}`);
    logger.info(
      `Swagger docs ${
        process.env.API_DOCS_ENABLED === 'true' ? 'on' : 'off'
      } (API_DOCS_ENABLED)`
    );
    logger.info(`WPPConnect-Server version: ${version}`);

    if (serverOptions.startAllSession) startAllSessions(serverOptions, logger);
    startResourceMonitor(logger, clientsArray);
    installGracefulShutdown(clientsArray as any, logger);
    startSessionRecycler({
      logger,
      serverOptions: serverOptions as ServerOptions,
      io,
    });
  });

  if (config.log.level === 'error' || config.log.level === 'warn') {
    console.log(`\x1b[33m ======================================================
Attention:
Your configuration is configured to show only a few logs, before opening an issue, 
please set the log to 'silly', copy the log that shows the error and open your issue.
======================================================
`);
  }

  return {
    app,
    routes,
    logger,
  };
}
