// The backend of the site's modules, installed by the api and the worker when they start (site/modules/index.ts).
import type { ServerModule } from "@aihot/backend/modules";
import { indieServerModule } from "@aihot/indie/server";
import { stockServerModule } from "@aihot/stock/server";

export const SERVER_MODULES: readonly ServerModule[] = [stockServerModule, indieServerModule];
