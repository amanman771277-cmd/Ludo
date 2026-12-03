import 'dotenv/config';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request, Response } from 'express';
import { createClubServer } from '../server/clubApp.ts';

let cachedApp: ReturnType<typeof createClubServer>['app'] | null = null;

function getApp() {
  if (!cachedApp) {
    cachedApp = createClubServer().app;
  }
  return cachedApp;
}

export default function handler(req: IncomingMessage, res: ServerResponse) {
  const app = getApp();
  return app(req as unknown as Request, res as unknown as Response);
}
