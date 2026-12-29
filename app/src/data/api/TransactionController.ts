import type { ModuleBuildContext } from "modules";
import { Controller } from "modules/Controller";
import {
   jsc,
   s,
   describeRoute,
   $console,
} from "bknd/utils";
import type { AppDataConfig } from "../data-schema";
import { EntityManager } from "data/entities";
import * as DataPermissions from "data/permissions";
import { WhereBuilder } from "data/entities/query/WhereBuilder";
import { Connection } from "data/connection/Connection";
import type { Kysely } from "kysely";
import type { DB, Field } from "bknd";
import type { FieldSpec } from "data/connection/Connection";
import type { SchemaResponse } from "data/connection/Connection";

export type TransactionStep = {
   op: "createOne" | "createMany" | "updateOne" | "deleteOne" | "deleteWhere";
   entity: string;
   data?: any;
   id?: any;
   where?: any;
};

const OP_PERMISSIONS: Record<string, any> = {
   createOne: DataPermissions.entityCreate,
   createMany: DataPermissions.entityCreate,
   updateOne: DataPermissions.entityUpdate,
   deleteOne: DataPermissions.entityDelete,
   deleteWhere: DataPermissions.entityDelete,
};

type TransactionSession = {
   trx: Kysely<DB>;
   em: EntityManager;
};

/**
 * Wraps a Connection so its `kysely` property points at a controlled
 * transaction `trx`. Keeps the transaction scoped without mutating the
 * shared module-level connection.
 */
class TransactionConnection extends Connection {
   override name: string;
   override kysely: Kysely<DB>;

   constructor(private readonly real: Connection, trx: Kysely<DB>) {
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

export class TransactionController extends Controller {
   /**
    * Active controlled transactions keyed by transactionId.
    * Each entry holds the kysely ControlledTransaction and a scoped
    * EntityManager that executes operations against it.
    *
    * The live kysely ControlledTransaction objects are runtime objects tied to
    * a specific database connection — they cannot be serialized to a database
    * table. They live only in memory for the current invocation.
    *
    * On serverless hosts (Vercel, Lambda, etc.) each invocation gets a fresh
    * instance, so a transaction started in one invocation won't be visible in
    * another. On serverless, transactions must complete (start → steps →
    * commit/rollback) within a single invocation. For cross-invocation
    * transactions, replace this map with a shared/distributed store keyed by
    * transactionId that holds enough context to reconstruct or look up the
    * transaction state.
    */
   private activeTransactions = new Map<string, TransactionSession>();

   constructor(private readonly ctx: ModuleBuildContext, private readonly config: AppDataConfig) {
      super();
   }

   override getController() {
      const { auth, permission } = this.middlewares;
      const hono = this.create().use(auth());
      const entitiesEnum = this.getEntitiesEnum(this.ctx.em);

      // info endpoint (just describes the schema)
      hono
         .get(
            "/",
            describeRoute({
               summary: "Retrieve transaction configuration",
               tags: ["transaction"],
            }),
         (c) => c.json({ steps: ["createOne", "createMany", "updateOne", "deleteOne", "deleteWhere"] }),
         );

      // start a new controlled transaction
      hono.post(
         "/",
         describeRoute({
            summary: "Start a controlled database transaction",
            tags: ["transaction"],
         }),
         async (c) => {
            // db.startTransaction().execute() returns a ControlledTransaction
            const trx = await this.ctx.em.connection.kysely.startTransaction().execute();
            const transactionId = crypto.randomUUID();

            const txConnection = new TransactionConnection(this.ctx.em.connection, trx);
            const txEm = new EntityManager(
               this.ctx.em.entities,
               txConnection,
               this.ctx.em.relations.all,
               this.ctx.em.indices,
               this.ctx.em.emgr,
            );

            this.activeTransactions.set(transactionId, { trx, em: txEm });

            $console.debug("[TransactionController] Started transaction", { transactionId });
            return c.json({ transactionId });
         },
      );

      // execute a single step within a transaction
      hono.post(
         "/:transactionId/step",
         describeRoute({
            summary: "Execute a single operation inside a transaction",
            tags: ["transaction"],
         }),
         jsc(
            "json",
            s.object({
               op: s.string({ enum: ["createOne", "createMany", "updateOne", "deleteOne", "deleteWhere"] }),
               entity: entitiesEnum,
               data: s.any().optional(),
               id: s.any().optional(),
               where: s.any().optional(),
            }),
         ),
         async (c) => {
            const { transactionId } = c.req.param();
            const { op, entity, data, id, where } = await c.req.valid("json");

            const session = this.activeTransactions.get(transactionId);
            if (!session) {
               return c.json({ ok: false, error: "Transaction not found or already completed" }, 404);
            }

            const { em: txEm } = session;
            const Entity = txEm.entity(entity);

            // Per-operation permission check
            const permission = OP_PERMISSIONS[op];
            if (permission) {
               this.ctx.guard.granted(permission, c, { entity });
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
                        throw new Error(`where clause is required for deleteWhere on entity "${entity}"`);
                     }

                     // Validate where fields against entity schema
                     const invalid = WhereBuilder.getPropertyNames(where).filter((field) => {
                        return typeof Entity.getField(field) === "undefined";
                     });
                     if (invalid.length > 0) {
                        throw new Error(`Invalid where field(s): ${invalid.join(", ")}`);
                     }

                     result = await txEm.mutator(entity).deleteWhere(where);
                     break;
                  }
               }

               $console.debug("[TransactionController] Step executed", { transactionId, op, entity });
               return c.json({ ok: true, data: result?.data });
            } catch (err: any) {
               $console.error("[TransactionController] Step error:", {
                  transactionId,
                  op,
                  entity,
                  error: err.message,
               });
               return c.json({ ok: false, error: err.message ?? "Step failed" }, 500);
            }
         },
      );

      // commit the transaction
      hono.post(
         "/:transactionId/commit",
         describeRoute({
            summary: "Commit a controlled transaction",
            tags: ["transaction"],
         }),
         async (c) => {
            const { transactionId } = c.req.param();
            const session = this.activeTransactions.get(transactionId);
            if (!session) {
               return c.json({ ok: false, error: "Transaction not found or already completed" }, 404);
            }
            try {
               await session.trx.commit().execute();
               this.activeTransactions.delete(transactionId);
               $console.debug("[TransactionController] Committed transaction", { transactionId });
               return c.json({ ok: true });
            } catch (err: any) {
               $console.error("[TransactionController] Commit error:", err);
               return c.json({ ok: false, error: err.message ?? "Commit failed" }, 500);
            }
         },
      );

      // rollback the transaction
      hono.post(
         "/:transactionId/rollback",
         describeRoute({
            summary: "Rollback a controlled transaction",
            tags: ["transaction"],
         }),
         async (c) => {
            const { transactionId } = c.req.param();
            const session = this.activeTransactions.get(transactionId);
            if (!session) {
               return c.json({ ok: false, error: "Transaction not found or already completed" }, 404);
            }
            try {
               await session.trx.rollback().execute();
               this.activeTransactions.delete(transactionId);
               $console.debug("[TransactionController] Rolled back transaction", { transactionId });
               return c.json({ ok: true });
            } catch (err: any) {
               $console.error("[TransactionController] Rollback error:", err);
               return c.json({ ok: false, error: err.message ?? "Rollback failed" }, 500);
            }
         },
      );

      return hono;
   }
}
