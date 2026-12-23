import * as dotenv from 'dotenv';
import * as path from 'node:path';
import * as fs from 'node:fs';
import 'reflect-metadata';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import * as express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/app-error';

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule, {
    bodyParser: false,
  });

  app.use(express.json({ limit: '25mb' }));
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));
  app.enableCors({
    origin: true,
    credentials: true,
  });
  app.useGlobalFilters(new GlobalExceptionFilter());

  // Serve built Vue SPA in production mode
  const webDistDir = path.resolve(__dirname, '../../web/dist');
  if (fs.existsSync(path.join(webDistDir, 'index.html'))) {
    app.use(express.static(webDistDir));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (
        req.method === 'GET' &&
        !req.path.startsWith('/api') &&
        !req.path.startsWith('/file.php') &&
        !req.path.startsWith('/socket.io')
      ) {
        res.sendFile(path.join(webDistDir, 'index.html'));
        return;
      }
      next();
    });
  }

  const port = Number(process.env.API_PORT || 3001);
  await app.listen(port, '0.0.0.0');
  logger.log(`SIMITA API listening on http://localhost:${port}`);
}

bootstrap().catch((err) => {
  console.error('Failed to start SIMITA API:', err);
  process.exit(1);
});
