import type { ModuleBuildContext } from "modules";
import { Controller } from "modules/Controller";
import {
   jsc,
   s,
   describeRoute,
} from "bknd/utils";
import type { AppDataConfig } from "../../../data/data-schema";
import { EntityManager } from "data/entities";
import * as DataPermissions from "data/permissions";

export type TransactionStep = {
   op: "createOne" | "createMany" | "updateOne" | "deleteOne" | "deleteWhere";
   entity: string;
   data?: any;
   id?: any;
   where?: any;
};

export type TransactionRequest = {
   steps: TransactionStep[];
};

export type TransactionResponse = {
   ok: boolean;
   results?: any[];
   error?: string;
};

export class TransactionController extends Controller {
   constructor(private readonly ctx: ModuleBuildContext, private readonly config: AppDataConfig) {
      super();
   }

   override getController() {
      const { permission, auth } = this.middlewares;
      const hono = this.create().use(auth(), permission(DataPermissions.entityCreate, {}));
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

      // main transaction endpoint
      hone.post(
         "/",
         describeRoute({
            summary: "Execute a transaction of database operations",
            tags: ["transaction"],
         }),
         jsc(
            "body",
            s.object({
               steps: s.array(
                  s.object({
                     op: s.string({ enum: ["createOne", "createMany", "updateOne", "deleteOne", "deleteWhere"] }),
                     entity: entitiesEnum,
                     data: s.any().optional(),
                     id: s.any().optional(),
                     where: s.any().optional(),
                  }).partial()
               ),
            }),
         ),
         permission(DataPermissions.entityCreate, {}),
         async (c) => {
            const { steps } = await c.req.valid("json");

            if (!steps || steps.length === 0) {
               return c.json({ ok: false, error: "steps array is required and must not be empty" }, 400);
            }

            // Execute all steps inside a single kysely transaction
            try {
               const results = await this.ctx.em.connection.kysely.transaction().execute(async (trx) => {
                  const stepResults: any[] = [];

                  for (const step of steps) {
                     const { op, entity, data, id, where } = step;
                     const Entity = this.ctx.em.entity(entity);

                     switch (op) {
                        case "createOne": {
                           const result = await trx.mutator(entity).insertOne(data ?? {});
                           stepResults.push({ ok: true, data: result.data });
                           break;
                        }

                        case "createMany": {
                           const result = await trx.mutator(entity).insertMany(data ?? []);
                           stepResults.push({ ok: true, data: result.data });
                           break;
                        }

                        case "updateOne": {
                           if (!id) {
                              throw new Error(`id is required for updateOne on entity "${entity}"`);
                           }
                           const result = await trx.mutator(entity).updateOne(id, data ?? {});
                           stepResults.push({ ok: true, data: result.data });
                           break;
                        }

                        case "deleteOne": {
                           if (!id) {
                              throw new Error(`id is required for deleteOne on entity "${entity}"`);
                           }
                           const result = await trx.mutator(entity).deleteOne(id);
                           stepResults.push({ ok: true, data: result.data });
                           break;
                        }

                        case "deleteWhere": {
                           if (!where || Object.keys(where).length === 0) {
                              throw new Error(`where clause is required for deleteWhere on entity "${entity}"`);
                           }
                           const result = await trx.mutator(entity).deleteWhere(where);
                           stepResults.push({ ok: true, data: result.data });
                           break;
                        }

                        default:
                           throw new Error(`Unknown operation: ${op}`);
                     }
                  }

                  return stepResults;
               });

               return c.json({ ok: true, results });
            } catch (err: any) {
               // Transaction was rolled back automatically by kysely on error
               // But we need to capture which steps succeeded and return the error
               $console.error("[TransactionController] Transaction error:", err);
               return c.json({ ok: false, error: err.message ?? "Transaction failed" }, 500);
            }
         },
      );

      return hono;
   }
}