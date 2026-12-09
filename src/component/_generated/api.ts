/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as buckets from "../buckets.js";
import type * as cloudflare_answers from "../cloudflare/answers.js";
import type * as cloudflare_deployToken from "../cloudflare/deployToken.js";
import type * as cloudflare_deployments from "../cloudflare/deployments.js";
import type * as cloudflare_download from "../cloudflare/download.js";
import type * as cloudflare_failure from "../cloudflare/failure.js";
import type * as cloudflare_http_impl from "../cloudflare/http/impl.js";
import type * as cloudflare_http_interface from "../cloudflare/http/interface.js";
import type * as cloudflare_names from "../cloudflare/names.js";
import type * as cloudflare_r2 from "../cloudflare/r2.js";
import type * as cloudflare_records from "../cloudflare/records.js";
import type * as cloudflare_signIn from "../cloudflare/signIn.js";
import type * as cloudflare_system from "../cloudflare/system.js";
import type * as cloudflare_values from "../cloudflare/values.js";
import type * as cloudflare_zones from "../cloudflare/zones.js";
import type * as connection from "../connection.js";
import type * as connector from "../connector.js";
import type * as deployments from "../deployments.js";
import type * as deviceSignIn from "../deviceSignIn.js";
import type * as records from "../records.js";
import type * as servers from "../servers.js";
import type * as zones from "../zones.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  buckets: typeof buckets;
  "cloudflare/answers": typeof cloudflare_answers;
  "cloudflare/deployToken": typeof cloudflare_deployToken;
  "cloudflare/deployments": typeof cloudflare_deployments;
  "cloudflare/download": typeof cloudflare_download;
  "cloudflare/failure": typeof cloudflare_failure;
  "cloudflare/http/impl": typeof cloudflare_http_impl;
  "cloudflare/http/interface": typeof cloudflare_http_interface;
  "cloudflare/names": typeof cloudflare_names;
  "cloudflare/r2": typeof cloudflare_r2;
  "cloudflare/records": typeof cloudflare_records;
  "cloudflare/signIn": typeof cloudflare_signIn;
  "cloudflare/system": typeof cloudflare_system;
  "cloudflare/values": typeof cloudflare_values;
  "cloudflare/zones": typeof cloudflare_zones;
  connection: typeof connection;
  connector: typeof connector;
  deployments: typeof deployments;
  deviceSignIn: typeof deviceSignIn;
  records: typeof records;
  servers: typeof servers;
  zones: typeof zones;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {};
