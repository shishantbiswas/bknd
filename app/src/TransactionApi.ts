import type { DataApi } from "data/api/DataApi";

/**
 * TransactionApi wraps `tx.data` mutating operations that are executed on the
 * server inside a controlled transaction. Each op is sent to the
 * /api/transaction/:transactionId/step endpoint and runs inside the server's
 * kysely controlled transaction, returning real data (ids included).
 *
 * DB atomicity is handled entirely by the server's kysely transaction
 * (commit/rollback). There is no client-side undo stack — if you need to clean
 * up external side-effects (uploaded files, queue jobs, emails), handle that
 * yourself outside the transaction.
 *
 * Usage:
 *   const tx = await api.data.createTransaction();
 *   try {
 *     const postRes = await tx.data.createOne("posts", { title: "hello" });
 *     await tx.commit();
 *   } catch {
 *     await tx.rollback(); // rolls back the server transaction
 *   }
 */
export class TransactionApi {
  /** The data sub-API — each create/update/delete hits the server transaction endpoint. */
  public data: TransactionDataApi;

  /** The DataApi used to commit/rollback and execute steps on the server. */
  readonly dataApi: DataApi;
  private readonly transactionId: string;

  constructor(dataApi: DataApi, transactionId: string) {
    this.dataApi = dataApi;
    this.transactionId = transactionId;
    this.data = new TransactionDataApi(this);
  }

  /** Commit the server-side transaction. */
  async commit(): Promise<{ ok: boolean; error?: string }> {
    return this.dataApi.commitTransaction(this.transactionId);
  }

  /** Rollback the server-side transaction. */
  async rollback(): Promise<{ ok: boolean; error?: string }> {
    return this.dataApi.rollbackTransaction(this.transactionId);
  }
}

/** Executes data-only mutating steps against the server transaction endpoint. */
class TransactionDataApi {
  private readonly api: TransactionApi;

  constructor(api: TransactionApi) {
    this.api = api;
  }

  private async step(op: string, entity: string, payload: any) {
    return this.api.dataApi.transactionStep(this.api.transactionId, { op, entity, ...payload });
  }

  async createOne<E extends string, Input = any>(
    entity: E,
    input: Input,
  ): Promise<{ ok: boolean; data?: any; error?: string }> {
    return this.step("createOne", entity, { data: input });
  }

  async createMany<E extends string, Input = any>(
    entity: E,
    input: Input[],
  ): Promise<{ ok: boolean; data?: any; error?: string }> {
    return this.step("createMany", entity, { data: input });
  }

  async updateOne<E extends string, Input = any>(
    entity: E,
    id: number | string,
    input: Input,
  ): Promise<{ ok: boolean; data?: any; error?: string }> {
    return this.step("updateOne", entity, { id, data: input });
  }

  async deleteOne<E extends string>(
    entity: E,
    id: number | string,
  ): Promise<{ ok: boolean; data?: any; error?: string }> {
    return this.step("deleteOne", entity, { id });
  }

  async deleteWhere<E extends string>(
    entity: E,
    where: any,
  ): Promise<{ ok: boolean; data?: any; error?: string }> {
    return this.step("deleteWhere", entity, { where });
  }
}
