import { registerHooks } from 'node:module';
import { resolve, load } from './typescript-loader.mjs';

// Synchronous hooks avoid an extra loader thread in each independent test child.
registerHooks({ resolve, load });
