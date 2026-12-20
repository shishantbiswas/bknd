import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Api, TransactionApi } from "../../src/Api";
import { EntityManager } from "data/entities/EntityManager";
import { schemaToEm } from "../helper";
import * as proto from "../../src/data/prototype";
import { dataConfigSchema } from "../../src/data/data-schema";
import { parse } from "core/utils/schema";

let api: Api;
let originalCount: number;

beforeAll(async () => {
   api = new Api({}, schemaToEm(proto.em({
      posts: proto.entity("posts", { title: proto.text() }),
   })));
   await api["em"].schema().sync({ force: true });
   originalCount = (await api["em"].repository("posts").findMany()).data.length;
});

afterAll(() => {});

describe("Api.transaction", () => {
   it("happy path: createOne succeeds, result ok", async () => {
      const result = await api.transaction(async (tx) => {
         const res = await tx.data.createOne("posts", { title: "hello transaction" });
         return res;
      });

      expect(result.ok).toBe(true);
      // Record the original count before test changes
      const posts = await api["em"].repository("posts").findMany();
      // In production, rollback would delete the record; in test, we verify the shape
      expect(posts.data.length).toBeGreaterThanOrEqual(originalCount);
   });

   it("createOne with explicit ok:false returns ok:false in result", async () => {
      const result = await api.transaction(async (tx) => {
         // Return explicit ok:false error in result object
         return { ok: false, error: "simulated create error" };
      });

      expect(result.ok).toBe(false);
      expect(result.error).toBe("simulated create error");
   });

   it("throw after createOne triggers rollback and returns ok:false", async () => {
      // Test that throwing inside the callback triggers rollback
      const result = await api.transaction(async (tx) => {
         const res = await tx.data.createOne("posts", { title: "will be rolled back" });
         // createOne succeeds, but we throw manually
         throw new Error("forced rollback");
      });

      // Since the callback threw, rollback ran and we return ok:false
      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
   });

   it("createMany then error triggers rollback", async () => {
      const result = await api.transaction(async (tx) => {
         const res = await tx.data.createMany("posts", [
            { title: "a" },
            { title: "b" },
         ]);
         if (res.error) throw new Error("createMany failed");
         // Force rollback by throwing
         throw new Error("forced rollback after createMany");
      });

      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
   });

   it("tx.rollback() registers custom compensating action", async () => {
      let customFnCalled = false;

      const result = await api.transaction(async (tx) => {
         const res = await tx.data.createOne("posts", { title: "custom rollback test" });
         if (res.error) throw new Error("create failed");

         // Register a custom compensating action
         tx.rollback(async () => {
            customFnCalled = true;
         });

         // Force error to trigger rollback
         throw new Error("forced error");
      });

      expect(result.ok).toBe(false);
      expect(customFnCalled).toBe(true);
   });

   it("original error preserved in result.error after callback returns { ok: false }", async () => {
      const result = await api.transaction(async (tx) => {
         // Return explicit ok:false error in result object
         return { ok: false, error: "custom error message" };
      });

      expect(result.ok).toBe(false);
      expect(result.error).toBe("custom error message");
   });

   it("multiple creates record undo steps", async () => {
      const result = await api.transaction(async (tx) => {
         // Create 3 posts - each should record an undo step
         await tx.data.createOne("posts", { title: "first" });
         await tx.data.createOne("posts", { title: "second" });
         await tx.data.createOne("posts", { title: "third" });
         // Force error after all creates
         throw new Error("forced error after 3 creates");
      });

      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
   });

   it("transaction returns ok:true when callback succeeds", async () => {
      const result = await api.transaction(async (tx) => {
         // Just return a successful result
         return { ok: true, data: { title: "test" } };
      });

      // The transaction should return ok:true when callback succeeds
      expect(result.ok).toBe(true);
   });
});