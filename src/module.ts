// A module is one feature of the backend (content, analytics, …). To add a feature, create
// src/modules/<name>/index.ts exporting a Module and list it in src/modules/index.ts.
//
// - `migrations`: SQL scripts, applied once each, in order (append new ones, never edit old ones).
// - `public`: routes mounted at /v1/<name> (the app's API, no auth).
// - `admin`: routes mounted at /admin/api/<name> (admin session required).
// - `start`: called once after migrations (timers, caches…).
// - `stop`: called on shutdown (timers, open connections).
import type { Database } from 'bun:sqlite';
import type { Hono } from 'hono';
import type { Config } from './config';

export type Env = { Variables: { ip: string } };

export type ModuleContext = { db: Database; config: Config };

export interface Module {
  name: string;
  migrations?: string[];
  public?: (app: Hono<Env>, ctx: ModuleContext) => void;
  admin?: (app: Hono<Env>, ctx: ModuleContext) => void;
  start?: (ctx: ModuleContext) => void;
  stop?: () => void;
}
