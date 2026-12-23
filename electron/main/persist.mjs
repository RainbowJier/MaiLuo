import { app } from 'electron';
import { createJsonStore } from './json-store.mjs';

const store = createJsonStore(() => app.getPath('userData'));

export const readJson = store.readJson;
export const writeJson = (name, data) => store.writeJson(name, data);
export const flushWrites = (timeoutMs) => store.flushAll(timeoutMs);
