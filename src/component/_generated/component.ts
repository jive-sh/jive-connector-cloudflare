/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    buckets: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: { account: string; location: string; name: string };
        },
        | {
            resource: {
              account: string;
              id: string;
              location: string;
              name: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              account: string;
              id: string;
              location: string;
              name: string;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      getObject: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          key: string;
        },
        | {
            expiresAt: number;
            headers: Record<string, string>;
            status: "ready";
            url: string;
            version: string;
          }
        | { status: "missing" }
        | { reason: string; status: "unavailable" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: {};
        },
        | {
            resources: Array<{
              account: string;
              id: string;
              location: string;
              name: string;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      listObjects: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          cursor?: string;
          id: string;
          prefix: string;
        },
        | {
            cursor: string | null;
            objects: Array<{ key: string; size: number; version: string }>;
            status: "listed";
          }
        | { reason: string; status: "unavailable" }
        | { reason: string; status: "refused" },
        Name
      >;
      putObject: FunctionReference<
        "action",
        "internal",
        {
          bytesBase64: string;
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          ifVersion: string | null;
          key: string;
        },
        | { status: "written"; version: string }
        | { currentVersion: string | null; status: "conflict" }
        | { reason: string; status: "unavailable" }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      removeObject: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          ifVersion: string;
          key: string;
        },
        | { status: "removed" }
        | { currentVersion: string | null; status: "conflict" }
        | { reason: string; status: "unavailable" }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {};
          connection: string;
          id: string;
        },
        | {
            resource: {
              account: string;
              id: string;
              location: string;
              name: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    connection: {
      activateAdditionalAccounts: FunctionReference<
        "mutation",
        "internal",
        { organization: string },
        null,
        Name
      >;
      additionalAccountsActive: FunctionReference<
        "query",
        "internal",
        { organization: string },
        boolean,
        Name
      >;
      allow: FunctionReference<
        "mutation",
        "internal",
        {
          connection: string;
          grants: Array<{
            immutableId?: string;
            instance: string;
            permission: string;
            resourceType: string;
          }>;
          holder: string;
          organization: string;
        },
        null,
        Name
      >;
      completeSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          sshPublicKey?: string;
          step: string;
        },
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      configurePasskeySigner: FunctionReference<
        "mutation",
        "internal",
        { key: string; organization: string; signer: string },
        null,
        Name
      >;
      connect: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          method?: string;
          organization: string;
          reach: Array<string>;
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      connectShared: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          method?: string;
          owner: string;
          requested: Array<{ provider: string; resourceType: string }>;
          uses: Array<{ organization: string; reach: Array<string> }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      disconnect: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          forgetUnreadable?: boolean;
          organization: string;
        },
        | { notEnded?: string; status: "disconnected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      exportSealed: FunctionReference<
        "query",
        "internal",
        { connection: string; organization: string },
        {
          account: { id: string; name: string };
          expiresAt: number | null;
          keyVersion: number;
          organization: string;
          reach: Array<string>;
          refreshable: boolean;
          resources: Array<{ provider: string; resourceType: string }>;
          sealed: string;
          system: string;
          uses?: Array<{ organization: string; reach: Array<string> }>;
        } | null,
        Name
      >;
      forOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        Array<{
          account: { id: string; name: string };
          connection: string;
          expiresAt: number | null;
          method?: string;
          resources: Array<{ provider: string; resourceType: string }>;
          setup: Array<
            | {
                _tag: "OrganizationPasskey";
                completedAt?: number;
                instructions: string;
                rpId: string;
                signerConfigured: boolean;
                step: string;
                url?: string;
              }
            | {
                _tag: "OrganizationSshKey";
                canAutomate?: boolean;
                completedAt?: number;
                instructions: string;
                keyTitle: string;
                sshPublicKey?: string;
                step: string;
                url?: string;
              }
          >;
          status:
            | { _tag: "Connected" }
            | { _tag: "SetupIncomplete"; missing: Array<string> }
            | { _tag: "SignInExpired" };
        }>,
        Name
      >;
      importSealed: FunctionReference<
        "action",
        "internal",
        {
          account: { id: string; name: string };
          expiresAt: number | null;
          fromSystem: string;
          keyVersion: number;
          method?: string;
          organization: string;
          reach: Array<string>;
          refreshable: boolean;
          resources: Array<{ provider: string; resourceType: string }>;
          sealed: string;
          uses?: Array<{ organization: string; reach: Array<string> }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      issue: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          grant: {
            immutableId?: string;
            instance: string;
            permission: string;
            resourceType: string;
          };
          job: {
            environment: string | null;
            idToken: string | null;
            repository: { id: string; name: string; owner: string };
            step: "context" | "build" | "deploy";
          };
        },
        | {
            expiresAt: number | null;
            status: "issued";
            variables: Record<string, string>;
          }
        | { reason: string; status: "unavailable" }
        | { reason: string; status: "refused" },
        Name
      >;
      ofOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        | { connection: string; status: "connected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      options: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          canonicalType?: string;
          description: string;
          deviceCodeHasUserCode?: boolean;
          id: string;
          inputs: Array<{
            description?: string;
            file?: boolean;
            input:
              { _tag: "FreeText" } | { _tag: "Choice"; options: Array<string> };
            label?: string;
            multiline?: boolean;
            name: string;
            optional?: boolean;
            secret?: boolean;
          }>;
          instructions?: string;
          label: string;
          setupSteps?: Array<
            | {
                _tag: "OrganizationPasskey";
                methods?: Array<string>;
                rpId: string;
                step: string;
              }
            | {
                _tag: "OrganizationSshKey";
                canAutomate?: boolean;
                host?: string;
                methods?: Array<string>;
                step: string;
              }
          >;
          signInHost?: string;
          steps: Array<{ kind: "device-code" | "oauth-pkce" | "done" }>;
        }>,
        Name
      >;
      pollSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          requestId: string;
          sshPublicKey?: string;
          step: string;
        },
        | {
            requestId: string;
            status: "waiting";
            step:
              | {
                  expiresAt: number;
                  kind: "device-code";
                  pollAfterMs: number;
                  userCode: string;
                  verificationUrl: string;
                  verificationUrlComplete?: string;
                }
              | {
                  authorizationUrl: string;
                  expiresAt: number;
                  kind: "oauth-pkce";
                  pollAfterMs: number;
                };
          }
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      request: FunctionReference<
        "query",
        "internal",
        {
          method?: string;
          replacing?: { connection: string; organization: string };
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            request: {
              parameters: Record<string, string>;
              scopes: Array<string>;
            };
            status: "ready";
            warning: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      schema: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          provider: string;
          resourceTypes: Array<{
            changes: any;
            description: string;
            events?: Array<{ description: string; name: string; payload: any }>;
            idParts?: Array<string>;
            label: string;
            module: string;
            name: string;
            operations: Array<{
              args: Record<string, { fieldType: any; optional: boolean }>;
              authorizeAt?: "createdIn";
              execution?: "action" | "mutation" | "query";
              idArguments: Array<{
                argument: string;
                permission: string;
                resourceType: string;
              }>;
              name: string;
              requires: string;
              returns: any;
              watchable?: boolean;
            }>;
            parent: any;
            permissionCapabilities?: Record<string, Array<string>>;
            permissions: Array<string>;
            requires: {
              create: string;
              get: string;
              list: string;
              remove: string;
              update: string;
            };
            resource: any;
            setup?: {
              args: Record<string, { fieldType: any; optional: boolean }>;
              authorizeAt?: "createdIn";
              requires: string;
              resourceArguments: Array<{
                argument: string;
                optional: boolean;
                provider: string;
                resourceType: string;
              }>;
              returns: any;
            };
            spec: any;
          }>;
        }>,
        Name
      >;
      setupSteps: FunctionReference<
        "query",
        "internal",
        {},
        Array<
          | {
              _tag: "OrganizationPasskey";
              methods?: Array<string>;
              rpId: string;
              step: string;
            }
          | {
              _tag: "OrganizationSshKey";
              canAutomate?: boolean;
              host?: string;
              methods?: Array<string>;
              step: string;
            }
        >,
        Name
      >;
      startSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          sshPublicKey?: string;
          step: string;
        },
        | {
            requestId: string;
            status: "waiting";
            step:
              | {
                  expiresAt: number;
                  kind: "device-code";
                  pollAfterMs: number;
                  userCode: string;
                  verificationUrl: string;
                  verificationUrlComplete?: string;
                }
              | {
                  authorizationUrl: string;
                  expiresAt: number;
                  kind: "oauth-pkce";
                  pollAfterMs: number;
                };
          }
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      status: FunctionReference<
        "query",
        "internal",
        { connection: string; organization: string },
        | {
            account: { id: string; name: string };
            expiresAt: number | null;
            status: "connected";
          }
        | { status: "missing" },
        Name
      >;
      types: FunctionReference<
        "query",
        "internal",
        {},
        Array<{ permissions: Array<string>; provider: string; type: string }>,
        Name
      >;
    };
    deployments: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            accountId: string;
            compute: { immutableId: string; type: string };
            name: string;
            storage: Array<{ immutableId: string; type: string }>;
          };
        },
        | {
            resource: {
              accountId: string;
              compute: { immutableId: string; type: string };
              id: string;
              name: string;
              storage: Array<{ immutableId: string; type: string }>;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              accountId: string;
              compute: { immutableId: string; type: string };
              id: string;
              name: string;
              storage: Array<{ immutableId: string; type: string }>;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: {};
        },
        | {
            resources: Array<{
              accountId: string;
              compute: { immutableId: string; type: string };
              id: string;
              name: string;
              storage: Array<{ immutableId: string; type: string }>;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {};
          connection: string;
          id: string;
        },
        | {
            resource: {
              accountId: string;
              compute: { immutableId: string; type: string };
              id: string;
              name: string;
              storage: Array<{ immutableId: string; type: string }>;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    deviceSignIn: {
      poll: FunctionReference<
        "action",
        "internal",
        {
          organization?: string;
          owner: string;
          requestId: string;
          uses: Array<{ organization: string; reach: Array<string> }>;
        },
        | { pollAfterMs: number; status: "pending" }
        | {
            account: string;
            connectionId?: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "denied" }
        | { status: "expired" }
        | { reason: string; status: "refused" },
        Name
      >;
      present: FunctionReference<
        "query",
        "internal",
        { organization: string; owner: string; requestId: string },
        {
          expiresAt: number;
          pollAfterMs: number;
          requestId: string;
          status: "started";
          userCode: string;
          verificationUrl: string;
          verificationUrlComplete?: string;
        } | null,
        Name
      >;
      start: FunctionReference<
        "action",
        "internal",
        {
          inputs?: Record<string, string>;
          method?: string;
          organization: string;
          owner: string;
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            expiresAt: number;
            pollAfterMs: number;
            requestId: string;
            status: "started";
            userCode: string;
            verificationUrl: string;
            verificationUrlComplete?: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
    };
    records: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            name: string;
            ttlSeconds?: number;
            type: string;
            value: string;
            zone: string;
          };
        },
        | {
            resource: {
              id: string;
              name: string;
              ttlSeconds: number | null;
              type: string;
              value: string;
              zone: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              id: string;
              name: string;
              ttlSeconds: number | null;
              type: string;
              value: string;
              zone: string;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { zone: string };
        },
        | {
            resources: Array<{
              id: string;
              name: string;
              ttlSeconds: number | null;
              type: string;
              value: string;
              zone: string;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: { ttlSeconds?: number; value?: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              id: string;
              name: string;
              ttlSeconds: number | null;
              type: string;
              value: string;
              zone: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    recordSets: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            name: string;
            ttlSeconds?: number;
            type: string;
            values: Array<string>;
            zone: string;
          };
        },
        | {
            resource: {
              id: string;
              name: string;
              ttlSeconds: number | null;
              type: string;
              values: Array<string>;
              zone: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              id: string;
              name: string;
              ttlSeconds: number | null;
              type: string;
              values: Array<string>;
              zone: string;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { zone: string };
        },
        | {
            resources: Array<{
              id: string;
              name: string;
              ttlSeconds: number | null;
              type: string;
              values: Array<string>;
              zone: string;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: { ttlSeconds?: number; values?: Array<string> };
          connection: string;
          id: string;
        },
        | {
            resource: {
              id: string;
              name: string;
              ttlSeconds: number | null;
              type: string;
              values: Array<string>;
              zone: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    servers: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            hosting:
              | { kind: "managed"; region: string }
              | { kind: "selfHosted"; url: string };
            name: string;
          };
        },
        | {
            resource: {
              hosting: "managed" | "selfHosted";
              id: string;
              name: string;
              url: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              hosting: "managed" | "selfHosted";
              id: string;
              name: string;
              url: string;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: {};
        },
        | {
            resources: Array<{
              hosting: "managed" | "selfHosted";
              id: string;
              name: string;
              url: string;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {};
          connection: string;
          id: string;
        },
        | {
            resource: {
              hosting: "managed" | "selfHosted";
              id: string;
              name: string;
              url: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    sites: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            domain?: string;
            repository: { name: string; owner: string };
          };
        },
        | {
            resource: {
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { owner: string };
        },
        | {
            resources: Array<{
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      previewPublication: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          revision: string;
        },
        | { status: "building" }
        | { status: "served" }
        | { reason: string; status: "failed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      publication: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          revision: string;
        },
        | { status: "building" }
        | { status: "served" }
        | { reason: string; status: "failed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      publish: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          expectedHeadSha?: string | null;
          files: Array<{ path: string; sha: string }>;
          id: string;
          message: string;
        },
        | { revision: string; status: "published" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      publishedFiles: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            files: Array<{ path: string; sha: string }>;
            headSha: string | null;
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      publishPreview: FunctionReference<
        "action",
        "internal",
        {
          branch: string;
          caller: { holder: string; organization: string };
          connection: string;
          files: Array<{ path: string; sha: string }>;
          id: string;
          message: string;
        },
        | { revision: string; status: "published"; url: string }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      setup: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          domain?: string | null;
          id: string;
          repository: {
            id: string;
            immutableId?: string;
            parts?: Record<string, string>;
            provider: "git-host";
            resourceType: "repository";
            system?: string;
          };
        },
        | {
            resource: {
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      stageFiles: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          files: Array<{ contentBase64: string; path: string }>;
          id: string;
        },
        | { files: Array<{ path: string; sha: string }>; status: "staged" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      stagePreviewFiles: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          files: Array<{ contentBase64: string; path: string }>;
          id: string;
        },
        | { files: Array<{ path: string; sha: string }>; status: "staged" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: { domain?: string | null };
          connection: string;
          id: string;
        },
        | {
            resource: {
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    zones: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: { name: string };
        },
        | {
            resource: { id: string; name: string; nameServers: Array<string> };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: { id: string; name: string; nameServers: Array<string> };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: {};
        },
        | {
            resources: Array<{
              id: string;
              name: string;
              nameServers: Array<string>;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {};
          connection: string;
          id: string;
        },
        | {
            resource: { id: string; name: string; nameServers: Array<string> };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
  };
