import type { App, AppPlugin } from "bknd";
import { Hono } from "hono";
import { jsc, s, $console } from "bknd/utils";
import type { ControlledTransaction } from "kysely";
import type { DB } from "bknd";
import { WhereBuilder } from "data/entities/query/WhereBuilder";
import { EntityManager } from "data/entities/EntityManager";
import { Connection } from "data/connection/Connection";
import type { Field } from "data/fields";
import type { FieldSpec } from "data/connection/Connection";
import type { SchemaResponse } from "data/connection/Connection";
import type { Permission } from "auth/authorize/Permission";
import * as DataPermissions from "data/permissions";
import type { Api, ApiFetcher } from "Api";

export type ServerfulTransactionStep = {
   op: "createOne" | "createMany" | "updateOne" | "deleteOne" | "deleteWhere";
   entity: string;
   data?: any;
   id?: any;
   where?: any;
};

export type ServerfulTransactionOptions = {
   /** Base path for the serverful transaction endpoints. @default "/api/serverful-transaction" */
   basePath?: string;
   /** Max concurrent transactions per server instance. @default 1000 */
   maxTransactions?: number;
   /** Transaction TTL in ms. Auto-rollback if exceeded. @default 300000 (5 min) */
   transactionTtl?: number;
   /** Enable periodic cleanup of expired transactions. Disable for serverless. @default true */
   enableCleanupInterval?: boolean;
};

export type ServerfulTransactionClientOptions = {
   /** Base URL of the bknd server. @default "http://localhost" */
   host?: string;
   /** Auth token for requests. */
   token?: string;
   /** Token transport: "header" | "cookie" | "none". @default "header" */
   token_transport?: "header" | "cookie" | "none";
   /** Custom fetcher. Defaults to global fetch. */
   fetcher?: ApiFetcher;
};

type ServerfulTransactionSession = {
   trx: ControlledTransaction<DB, []>;
   em: EntityManager;
   createdAt: number;
};

/**
 * Wraps a Connection so its `kysely` property points at a controlled
 * transaction `trx`. Keeps the transaction scoped without mutating the
 * shared module-level connection.
 */
class ServerfulTransactionConnection extends Connection {
   override name: string;
   override kysely: ControlledTransaction<DB, []>;

   constructor(
      private readonly real: Connection,
      trx: ControlledTransaction<DB, []>,
   ) {
      super(trx as any);
      this.name = real.name;
      this.kysely = trx as any;
   }

   override toDriver(value: unknown, field: Field): unknown {
      return this.real.toDriver(value, field);
   }

   override fromDriver(value: any, field: Field): unknown {
      return this.real.fromDriver(value, field);
   }

   override getFieldSchema(spec: FieldSpec, strict?: boolean): SchemaResponse {
      return this.real.getFieldSchema(spec, strict);
   }
}

/**
 * OP_PERMISSIONS for per-operation checks.
 */
const OP_PERMISSIONS: Record<string, Permission<any, any, any, any>> = {
   createOne: DataPermissions.entityCreate,
   createMany: DataPermissions.entityCreate,
   updateOne: DataPermissions.entityUpdate,
   deleteOne: DataPermissions.entityDelete,
   deleteWhere: DataPermissions.entityDelete,
};

/**
 * Server-side: register the serverful transaction endpoints on the app server.
 *
 * Starts a kysely controlled transaction (`startTransaction().execute()`),
 * stores it in an in-memory map keyed by `transactionId`, and registers the
 * HTTP endpoints (start/step/commit/rollback) on the app server.
 *
 * Because the live `kysely.ControlledTransaction` is a runtime object tied to
 * a specific DB connection, it cannot be serialized to a database table. It
 * lives only in memory for the current invocation.
 *
 * On serverless hosts (Vercel, Lambda, etc.) each invocation gets a fresh
 * instance, so the entire transaction (start → steps → commit/rollback) must
 * complete within a single request. For cross-invocation transactions you
 * would need to replace this map with a shared/distributed store.
 *
 * @param app - The bknd App instance
 * @param options - Optional basePath for endpoints (default: "/api/serverful-transaction")
 * @returns Object with `getActiveTransactions()` for debugging/monitoring
 */
export function setupServerfulTransaction(
   app: App,
   options: ServerfulTransactionOptions = {},
): { getActiveTransactions: () => Map<string, ServerfulTransactionSession> } {
   return _setupServerEndpoints(app, options);
}

/**
 * Internal server setup - contains all Hono endpoint logic.
 */
function _setupServerEndpoints(
   app: App,
   options: ServerfulTransactionOptions,
): { getActiveTransactions: () => Map<string, ServerfulTransactionSession> } {
   const basePath = options.basePath ?? "/api/serverful-transaction";
   const maxTransactions = options.maxTransactions ?? 1000;
   const transactionTtl = options.transactionTtl ?? 300000; // 5 min default
   const enableCleanupInterval = options.enableCleanupInterval ?? true;

   const activeTransactions = new Map<string, ServerfulTransactionSession>();

   // Cleanup abandoned transactions periodically (skip in serverless)
   if (enableCleanupInterval) {
      const cleanupInterval = setInterval(() => {
         const now = Date.now();
         for (const [id, session] of activeTransactions.entries()) {
            if (now - session.createdAt > transactionTtl) {
               // Attempt rollback on timeout
               session.trx.rollback().execute().catch((err) => {
                  $console.error("[serverfulTransaction] TTL rollback failed:", { id, error: err });
               });
               activeTransactions.delete(id);
               $console.debug("[serverfulTransaction] Cleaned up expired transaction", { id });
            }
         }
      }, Math.min(transactionTtl, 60000)); // Run at least every minute

      // Clear interval on process exit (best effort)
      const cleanup = () => clearInterval(cleanupInterval);
      process.on("exit", cleanup);
      process.on("SIGTERM", cleanup);
      process.on("SIGINT", cleanup);
   }

   const hono = new Hono();

   // info endpoint
   hono.get("/", (c) => {
      return c.json({
         steps: ["createOne", "createMany", "updateOne", "deleteOne", "deleteWhere"],
      });
   });

   // start a new controlled transaction
   hono.post("/", async (c) => {
      if (activeTransactions.size >= maxTransactions) {
         return c.json({ ok: false, error: "Too many concurrent transactions" }, 503);
      }
      const trx = await app.connection.kysely.startTransaction().execute();
      const transactionId = crypto.randomUUID();

      const txConnection = new ServerfulTransactionConnection(app.connection, trx);
      const txEm = new EntityManager(
         app.em.entities,
         txConnection,
         app.em.relations.all,
         app.em.indices,
         app.em.emgr,
      );

      activeTransactions.set(transactionId, { trx, em: txEm, createdAt: Date.now() });

      $console.debug("[serverfulTransaction] Started", { transactionId });
      return c.json({ ok: true, data: { transactionId } });
   });

   // execute a single step
   hono.post(
      "/:transactionId/step",
      jsc(
         "json",
         s.object({
            op: s.string({
               enum: ["createOne", "createMany", "updateOne", "deleteOne", "deleteWhere"],
            }),
            entity: s.string(),
            data: s.any().optional(),
            id: s.any().optional(),
            where: s.any().optional(),
         }),
      ),
      async (c) => {
         const { transactionId } = c.req.param();
         const { op, entity, data, id, where } = await c.req.valid("json");

         const session = activeTransactions.get(transactionId);
         if (!session) {
            return c.json({ ok: false, error: "Transaction not found or already completed" }, 404);
         }

         const { em: txEm } = session;
         const Entity = txEm.entity(entity);

         // Per-operation permission check
         const permission = OP_PERMISSIONS[op];
         if (permission) {
            const guard = (app as any).modules?.ctx()?.guard;
            if (guard) {
               guard.granted(permission, c as any, { entity });
            } else {
               // No guard available - deny by default for security
               return c.json({ ok: false, error: "Permission check unavailable" }, 403);
            }
         }

         try {
            let result: any;
            switch (op) {
               case "createOne": {
                  result = await txEm.mutator(entity).insertOne(data ?? {});
                  break;
               }
               case "createMany": {
                  result = await txEm.mutator(entity).insertMany(data ?? []);
                  break;
               }
               case "updateOne": {
                  if (!id) {
                     throw new Error(`id is required for updateOne on entity "${entity}"`);
                  }
                  result = await txEm.mutator(entity).updateOne(id, data ?? {});
                  break;
               }
               case "deleteOne": {
                  if (!id) {
                     throw new Error(`id is required for deleteOne on entity "${entity}"`);
                  }
                  result = await txEm.mutator(entity).deleteOne(id);
                  break;
               }
               case "deleteWhere": {
                  if (!where || typeof where !== "object" || Object.keys(where).length === 0) {
                     throw new Error(
                        `where clause is required for deleteWhere on entity "${entity}"`,
                     );
                  }
                  const invalid = WhereBuilder.getPropertyNames(where).filter((field) => {
                     try {
                        return typeof Entity.getField(field) === "undefined";
                     } catch {
                        return true; // Treat as invalid if getField throws
                     }
                  });
                  if (invalid.length > 0) {
                     throw new Error(`Invalid where field(s): ${invalid.join(", ")}`);
                  }
                  result = await txEm.mutator(entity).deleteWhere(where);
                  break;
               }
            }

            $console.debug("[serverfulTransaction] Step executed", {
               transactionId,
               op,
               entity,
            });
            return c.json({ ok: true, data: result?.data });
         } catch (err: any) {
            $console.error("[serverfulTransaction] Step error:", {
               transactionId,
               op,
               entity,
               error: err.message,
            });
            try {
               await session.trx.rollback().execute();
            } catch (rbErr) {
               $console.error("[serverfulTransaction] Rollback on step error failed:", rbErr);
               // Do NOT delete transaction - rollback failed, keep for retry
               return c.json({ ok: false, error: err.message ?? "Step failed" }, 500);
            }
            activeTransactions.delete(transactionId);
            return c.json({ ok: false, error: err.message ?? "Step failed" }, 500);
         }
      },
   );

   // commit
   hono.post("/:transactionId/commit", async (c) => {
      const { transactionId } = c.req.param();
      const session = activeTransactions.get(transactionId);
      if (!session) {
         return c.json({ ok: false, error: "Transaction not found or already completed" }, 404);
      }
      try {
         await session.trx.commit().execute();
         activeTransactions.delete(transactionId);
         $console.debug("[serverfulTransaction] Committed", { transactionId });
         return c.json({ ok: true });
      } catch (err: any) {
         $console.error("[serverfulTransaction] Commit error:", err);
         return c.json({ ok: false, error: err.message ?? "Commit failed" }, 500);
      }
   });

   // rollback
   hono.post("/:transactionId/rollback", async (c) => {
      const { transactionId } = c.req.param();
      const session = activeTransactions.get(transactionId);
      if (!session) {
         return c.json({ ok: false, error: "Transaction not found or already completed" }, 404);
      }
      try {
         await session.trx.rollback().execute();
         activeTransactions.delete(transactionId);
         $console.debug("[serverfulTransaction] Rolled back", { transactionId });
         return c.json({ ok: true });
      } catch (err: any) {
         $console.error("[serverfulTransaction] Rollback error:", err);
         return c.json({ ok: false, error: err.message ?? "Rollback failed" }, 500);
      }
   });

   // register routes on the app server
   app.server.route(basePath, hono);

   return {
      getActiveTransactions: () => activeTransactions,
   };
}

/**
 * Client-side TransactionApi.
 *
 * Provides a client for server-side controlled transactions. Each operation
 * executes inside a single server-side Kysely transaction, returning real
 * generated IDs immediately so they can be used in subsequent operations.
 *
 * **Standalone usage:**
 * ```ts
 * const tx = serverfulTransaction({ host: "http://localhost", token: "abc" });
 * await tx.create();
 * const post = await tx.createOne("posts", { title: "hello" });
 * await tx.createOne("comments", { post_id: post.data.id, content: "nice" });
 * await tx.commit();
 * ```
 *
 * **Integrated with Api (recommended):**
 * ```ts
 * const api = new Api({ host: "http://localhost", token: "abc" });
 * const tx = serverfulTransaction();
 * tx.bindToApi(api); // copies host/token/fetcher, exposes api.transaction
 *
 * await api.transaction.create();
 * const post = await api.transaction.createOne("posts", { title: "hello" });
 * await api.transaction.createOne("comments", { post_id: post.data.id, content: "nice" });
 * await api.transaction.commit();
 * ```
 *
 * **Auto-commit / rollback:**
 * ```ts
 * await api.transaction.run(async (tx) => {
 *    const post = await tx.createOne("posts", { title: "hello" });
 *    await tx.createOne("comments", { post_id: post.data.id, content: "nice" });
 * }); // commits on success, rolls back on error
 * ```
 *
 * **Custom authenticated requests:**
 * ```ts
 * const res = await api.transaction.fetch("/api/custom", {
 *    method: "POST",
 *    body: JSON.stringify({ foo: "bar" })
 * });
 * ```
 */
export class TransactionApi {
   /** Direct mutating methods (createOne, createMany, updateOne, deleteOne, deleteWhere). */
   public createOne: (
      entity: string,
      input: any,
   ) => Promise<{ ok: boolean; data?: any; error?: string }>;
   public createMany: (
      entity: string,
      input: any[],
   ) => Promise<{ ok: boolean; data?: any; error?: string }>;
   public updateOne: (
      entity: string,
      id: any,
      input: any,
   ) => Promise<{ ok: boolean; data?: any; error?: string }>;
   public deleteOne: (
      entity: string,
      id: any,
   ) => Promise<{ ok: boolean; data?: any; error?: string }>;
   public deleteWhere: (
      entity: string,
      where: any,
   ) => Promise<{ ok: boolean; data?: any; error?: string }>;

   host: string;
   private token?: string;
   token_transport: "header" | "cookie" | "none";
   private fetcher: ApiFetcher;

   /** Current server transaction id (set after create()). */
   private transactionId: string | null = null;

   constructor(opts: ServerfulTransactionClientOptions = {}) {
      this.host = opts.host ?? "http://localhost";
      this.token = opts.token;
      this.token_transport = opts.token_transport ?? "header";
      this.fetcher = opts.fetcher ?? fetch;

      this.createOne = (entity, input) => this.step("createOne", entity, { data: input });
      this.createMany = (entity, input) => this.step("createMany", entity, { data: input });
      this.updateOne = (entity, id, input) => this.step("updateOne", entity, { id, data: input });
      this.deleteOne = (entity, id) => this.step("deleteOne", entity, { id });
      this.deleteWhere = (entity, where) => this.step("deleteWhere", entity, { where });
   }

   /**
    * Bind this TransactionApi to an Api instance.
    *
    * Copies the Api's host, auth token, token_transport, and fetcher at bind time.
    * Also attaches this TransactionApi as `api.transaction` for convenient access.
    *
    * ```ts
    * const api = new Api({ host: "http://localhost", token: "abc" });
    * const tx = serverfulTransaction();
    * tx.bindToApi(api);
    * // now api.transaction.createOne(...) works
    * ```
    *
    * @param api - The Api instance to bind to
    */
   bindToApi(api: Api): void {
      this.host = api.options.host ?? this.host;
      const auth = api.getAuthState();
      if (auth.token) this.token = auth.token;
      this.token_transport = api.token_transport;
      this.fetcher = api.options.fetcher ?? this.fetcher;
      // Attach to api.transaction for convenient access (api class may not declare this property)
      (api as any).transaction = this;
   }

   private authHeaders(): Headers {
      const headers = new Headers({ Accept: "application/json" });
      if (this.token && this.token_transport === "header") {
         headers.set("Authorization", `Bearer ${this.token}`);
      }
      return headers;
   }

   private requireTransactionId(): string {
      if (!this.transactionId) {
         throw new Error(
            "No active transaction. Call tx.create() first, or use tx.run(fn) to auto-manage.",
         );
      }
      return this.transactionId;
   }

   private async _request<T>(
      url: string,
      init: RequestInit = {},
   ): Promise<{ ok: boolean; data?: T; error?: string }> {
      const headers = this.authHeaders();
      headers.set("Content-Type", "application/json");
      if (init.headers) {
         const extra = new Headers(init.headers);
         extra.forEach((v, k) => void headers.set(k, v));
      }

      const res = await this.fetcher(url, { ...init, headers });

      let body: any;
      try {
         body = await res.json();
      } catch {
         body = {};
      }

      if (!res.ok) {
         return { ok: false, error: body?.error ?? "Request failed" };
      }
      // Server returns { ok: true, data: ... } - extract data, not whole body
      return { ok: true, data: body?.data, error: undefined };
   }

   private async step(op: string, entity: string, payload: any) {
      return this._request(
         `${this.host}/api/serverful-transaction/${this.requireTransactionId()}/step`,
         {
            method: "POST",
            body: JSON.stringify({ op, entity, ...payload }),
         },
      );
   }

   /** Make an authenticated request to the server using this TransactionApi's host/token/fetcher. */
   async fetch(path: string, init?: RequestInit): Promise<Response> {
      const headers = this.authHeaders();
      headers.set("Content-Type", "application/json");
      if (init?.headers) {
         const extra = new Headers(init.headers);
         extra.forEach((v, k) => void headers.set(k, v));
      }
      return this.fetcher(`${this.host}${path}`, { ...init, headers });
   }

   /** Start a server-side controlled transaction. Returns this for chaining. */
   async create(): Promise<this> {
      const res = await this._request<{ transactionId: string }>(
         `${this.host}/api/serverful-transaction`,
         { method: "POST" },
      );

      if (!res.ok || !res.data?.transactionId) {
         throw new Error(res.error ?? "Failed to start transaction");
      }

      this.transactionId = res.data.transactionId;
      return this;
   }

   /** Commit the server-side transaction. */
   async commit(): Promise<{ ok: boolean; results?: any[]; error?: string }> {
      const id = this.requireTransactionId();
      const res = await this._request<{ results?: any[] }>(
         `${this.host}/api/serverful-transaction/${id}/commit`,
         { method: "POST" },
      );

      this.transactionId = null;
      if (!res.ok) {
         return { ok: false, error: res.error ?? "Commit failed" };
      }
      return { ok: true, results: res.data?.results };
   }

   /** Rollback the server-side transaction. */
   async rollback(): Promise<{ ok: boolean; error?: string }> {
      const id = this.requireTransactionId();
      const res = await this._request(`${this.host}/api/serverful-transaction/${id}/rollback`, {
         method: "POST",
      });

      this.transactionId = null;
      if (!res.ok) {
         return { ok: false, error: res.error ?? "Rollback failed" };
      }
      return { ok: true };
   }

   /**
    * Auto-managed transaction: create, run fn, commit on success, rollback on error.
    *
    *   await api.transaction.run(async (tx) => {
    *      const post = await tx.createOne("posts", { title: "hello" });
    *      await tx.createOne("comments", {
    *         post_id: post.data.id,
    *         content: "nice post",
    *      });
    *   });
    */
   async run<T>(
      fn: (tx: TransactionApi) => Promise<T>,
   ): Promise<{ ok: true; value: T } | { ok: false; error: any }> {
      await this.create();
      try {
         const value = await fn(this);
         await this.commit();
         return { ok: true, value };
      } catch (err: any) {
         try {
            await this.rollback();
         } catch {
            // rollback failed; report original error
         }
         return { ok: false, error: err };
      }
   }
}

/**
 * Creates a new client-side TransactionApi instance.
 *
 * ```ts
 * import { serverfulTransaction } from "bknd/plugins/data/serverful-transaction";
 *
 * const tx = serverfulTransaction({ host: "http://localhost", token: "abc" });
 * await tx.create();
 * const post = await tx.createOne("posts", { title: "hello" });
 * ```
 *
 * @param opts - Client options (host, token, token_transport, fetcher)
 * @returns TransactionApi instance
 */
export function serverfulTransaction(opts: ServerfulTransactionClientOptions = {}): TransactionApi {
   return new TransactionApi(opts);
}

/**
 * bknd plugin entry point. Registers the serverful transaction endpoints on the app
 * server at `/api/serverful-transaction` (customizable via `basePath`).
 *
 * **Server-side:**
 * ```ts
 * import { serverfulTransactionPlugin } from "bknd/plugins/data/serverful-transaction";
 * createApp({ plugins: [serverfulTransactionPlugin({ basePath: "/api/tx" })] });
 * ```
 *
 * **Client-side:** see {@link TransactionApi} and {@link serverfulTransaction}.
 */
export const serverfulTransactionPlugin =
   (options?: ServerfulTransactionOptions): AppPlugin =>
   (app) => {
      return {
         name: "serverfulTransaction",
         onBuilt: async () => {
            setupServerfulTransaction(app, options);
         },
      };
   };
