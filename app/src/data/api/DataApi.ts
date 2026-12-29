import type { DB, EntityData, RepoQueryIn } from "bknd";

import type { Insertable, Selectable, Updateable } from "kysely";
import { type BaseModuleApiOptions, ModuleApi, type PrimaryFieldType } from "modules";
import type { FetchPromise, ResponseObject } from "modules/ModuleApi";
import type { RepositoryResultJSON } from "data/entities/query/RepositoryResult";
import { TransactionApi } from "../../TransactionApi";

export type DataApiOptions = BaseModuleApiOptions & {
   queryLengthLimit: number;
   defaultQuery: Partial<RepoQueryIn>;
};

export class DataApi extends ModuleApi<DataApiOptions> {
   protected override getDefaultOptions(): Partial<DataApiOptions> {
      return {
         basepath: "/api/data",
         queryLengthLimit: 1000,
         defaultQuery: {
            limit: 10,
         },
      };
   }

   private requireObjectSet(obj: any, message?: string) {
      if (!obj || typeof obj !== "object" || Object.keys(obj).length === 0) {
         throw new Error(message ?? "object is required");
      }
   }

   readOne<E extends keyof DB | string>(
      entity: E,
      id: PrimaryFieldType,
      query: Omit<RepoQueryIn, "where" | "limit" | "offset"> = {},
   ) {
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      return this.get<RepositoryResultJSON<Data>>(["entity", entity as any, id], query);
   }

   readOneBy<E extends keyof DB | string>(
      entity: E,
      query: Omit<RepoQueryIn, "limit" | "offset" | "sort"> = {},
   ) {
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      type T = RepositoryResultJSON<Data>;

      // @todo: if none found, still returns meta...

      return this.readMany(entity, {
         ...query,
         limit: 1,
         offset: 0,
      }).refine((data) => data[0]) as unknown as FetchPromise<ResponseObject<T>>;
   }

   readMany<E extends keyof DB | string>(entity: E, query: RepoQueryIn = {}) {
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      type T = RepositoryResultJSON<Data[]>;

      const input = query ?? this.options.defaultQuery;
      const req = this.get<T>(["entity", entity as any], input);

      if (req.request.url.length <= this.options.queryLengthLimit) {
         return req;
      }

      return this.post<T>(["entity", entity as any, "query"], input);
   }

   readManyByReference<E extends keyof DB | string, R extends keyof DB | string>(
      entity: E,
      id: PrimaryFieldType,
      reference: R,
      query: RepoQueryIn = {},
   ) {
      type Data = R extends keyof DB ? Selectable<DB[R]> : EntityData;
      return this.get<RepositoryResultJSON<Data[]>>(
         ["entity", entity as any, id, reference],
         query ?? this.options.defaultQuery,
      );
   }

   createOne<E extends keyof DB | string, Input = E extends keyof DB ? DB[E] : EntityData>(
      entity: E,
      input: Insertable<Input>,
   ) {
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      return this.post<RepositoryResultJSON<Data>>(["entity", entity as any], input);
   }

   createMany<E extends keyof DB | string, Input = E extends keyof DB ? DB[E] : EntityData>(
      entity: E,
      input: Insertable<Input>[],
   ) {
      if (!input || !Array.isArray(input) || input.length === 0) {
         throw new Error("input is required");
      }
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      return this.post<RepositoryResultJSON<Data[]>>(["entity", entity as any], input);
   }

   updateOne<E extends keyof DB | string, Input = E extends keyof DB ? DB[E] : EntityData>(
      entity: E,
      id: PrimaryFieldType,
      input: Updateable<Input>,
   ) {
      if (!id) throw new Error("ID is required");
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      return this.patch<RepositoryResultJSON<Data>>(["entity", entity as any, id], input);
   }

   updateMany<E extends keyof DB | string, Input = E extends keyof DB ? DB[E] : EntityData>(
      entity: E,
      where: RepoQueryIn["where"],
      update: Updateable<Input>,
   ) {
      this.requireObjectSet(where);
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      return this.patch<RepositoryResultJSON<Data[]>>(["entity", entity as any], {
         update,
         where,
      });
   }

   deleteOne<E extends keyof DB | string>(entity: E, id: PrimaryFieldType) {
      if (!id) throw new Error("ID is required");
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      return this.delete<RepositoryResultJSON<Data>>(["entity", entity as any, id]);
   }

   deleteMany<E extends keyof DB | string>(entity: E, where: RepoQueryIn["where"]) {
      this.requireObjectSet(where);
      type Data = E extends keyof DB ? Selectable<DB[E]> : EntityData;
      return this.delete<RepositoryResultJSON<Data>>(["entity", entity as any], where);
   }

   count<E extends keyof DB | string>(entity: E, where: RepoQueryIn["where"] = {}) {
      return this.post<RepositoryResultJSON<{ entity: E; count: number }>>(
         ["entity", entity as any, "fn", "count"],
         where,
      );
   }

   exists<E extends keyof DB | string>(entity: E, where: RepoQueryIn["where"] = {}) {
      return this.post<RepositoryResultJSON<{ entity: E; exists: boolean }>>(
         ["entity", entity as any, "fn", "exists"],
         where,
      );
   }

   /**
    * Start a server-side controlled transaction and return a `TransactionApi`
    * bound to it. Every `tx.data.*` operation is sent to the
    * /api/transaction/:transactionId/step endpoint and executes inside the
    * server's kysely controlled transaction, returning real data (ids included).
    *
    * Data-only: `tx.data` is the only sub-API. Media uploads and other external
    * side-effects happen outside the transaction — call them via the existing
    * APIs and register cleanup with `tx.registerRollback()`.
    *
    * @example
    * ```ts
    * const tx = await api.data.createTransaction();
    * try {
    *    const mediaRes = await api.media.upload(fileData); // outside the transaction
    *
    *    const postRes = await tx.data.createOne("posts", { media_id: mediaRes.data.id });
    *    if (postRes.error) throw new Error("post creation failed");
    *
    *    tx.registerRollback(async () => {
    *       await api.media.delete(mediaRes.path);
    *    });
    *
    *    await tx.commit();
    * } catch {
    *    await tx.rollback(); // rolls back server tx + runs registerRollback fns
    * }
    * ```
    */
   async createTransaction(): Promise<TransactionApi> {
      const headers = new Headers({
         "Content-Type": "application/json",
         Accept: "application/json",
      });
      if (this.options.token && this.options.token_transport === "header") {
         headers.set("Authorization", `Bearer ${this.options.token}`);
      }

      const res = await this.fetcher(`${this.options.host}/api/transaction`, {
         method: "POST",
         headers,
      });

      let body: any;
      try {
         body = await res.json();
      } catch {
         body = {};
      }

      if (!res.ok || !body?.transactionId) {
         throw new Error(body?.error ?? "Failed to start transaction");
      }

      return new TransactionApi(this, body.transactionId);
   }

   /**
    * Execute a single operation inside a server-controlled transaction.
    * Used internally by TransactionDataApi.
    */
   async transactionStep(
      transactionId: string,
      step: { op: string; entity: string; data?: any; id?: any; where?: any },
   ): Promise<{ ok: boolean; data?: any; error?: string }> {
      const headers = new Headers({
         "Content-Type": "application/json",
         Accept: "application/json",
      });
      if (this.options.token && this.options.token_transport === "header") {
         headers.set("Authorization", `Bearer ${this.options.token}`);
      }

      const res = await this.fetcher(
         `${this.options.host}/api/transaction/${transactionId}/step`,
         {
            method: "POST",
            headers,
            body: JSON.stringify(step),
         },
      );

      let body: any;
      try {
         body = await res.json();
      } catch {
         body = {};
      }

      if (!res.ok) {
         return { ok: false, error: body?.error ?? "Step failed" };
      }

      return { ok: true, data: body?.data, error: undefined };
   }

   /** Commit a server-controlled transaction. */
   async commitTransaction(transactionId: string): Promise<{ ok: boolean; error?: string }> {
      const headers = new Headers({ Accept: "application/json" });
      if (this.options.token && this.options.token_transport === "header") {
         headers.set("Authorization", `Bearer ${this.options.token}`);
      }

      const res = await this.fetcher(
         `${this.options.host}/api/transaction/${transactionId}/commit`,
         { method: "POST", headers },
      );

      if (!res.ok) {
         return { ok: false, error: "Commit failed" };
      }
      return { ok: true };
   }

   /** Rollback a server-controlled transaction. */
   async rollbackTransaction(transactionId: string): Promise<{ ok: boolean; error?: string }> {
      const headers = new Headers({ Accept: "application/json" });
      if (this.options.token && this.options.token_transport === "header") {
         headers.set("Authorization", `Bearer ${this.options.token}`);
      }

      const res = await this.fetcher(
         `${this.options.host}/api/transaction/${transactionId}/rollback`,
         { method: "POST", headers },
      );

      if (!res.ok) {
         return { ok: false, error: "Rollback failed" };
      }
      return { ok: true };
   }
}
