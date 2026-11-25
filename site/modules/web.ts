// What the site's modules add to the web pages (site/modules/index.ts).
import type { WebModule } from "@aihot/web/modules";
import { indieWebModule } from "@aihot/indie/web";
import { stockWebModule } from "@aihot/stock/web";

export const WEB_MODULES: readonly WebModule[] = [stockWebModule, indieWebModule];
