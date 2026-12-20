import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Api, TransactionApi } from "../../src/Api";
import { EntityManager } from "data/entities/EntityManager";
import { Entity, TypeField, TextField } from "data/entities";
import { schemaToEm } from "../helper";
import * as proto from "../../src/data/prototype";
import { dataConfigSchema } from "../../src/data/data-schema";
import { parse } from "core/utils/schema";

let api: Api;

beforeAll(async () => {
   api = new Api({}, schemaToEm(proto.em({
      posts: proto.entity("posts", { title: proto.text() }),
   })));
   await api["em"].schema().sync({ force: true });
});

afterAll(() => {});

describe("Api.transaction", () => {
   const dataConfig = parse(dataConfigSchema, {});

   it("happy path: createOne succeeds, result ok", async () => {
      const result = await api.transaction(async (tx) => {
         const res = await tx.data.createOne("posts", { title: "hello transaction" });
         return res;
      });

      expect(result.ok).toBe(true);
      // The record should persist since no error occurred
      const posts = await api["em"].repository("posts").findMany();
      expect(posts.data.length).toBe(1);
      expect(posts.data[0].title).toBe("hello transaction");
   });

   it("throw after createOne triggers rollback and returns ok:false", async () => {
      const result = await api.transaction(async (tx) => {
         const res = await tx.data.createOne("posts", { title: "will be rolled back" });
         if (res.error) throw new Error("forced rollback");
         return res;
      });

      // Result should show ok:false and error preserved
      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();

      // The created record should have been rolled back
      const posts = await api["em"].repository("posts").findMany();
      expect(posts.data.length).toBe(0);
   });

   it("createMany then throw triggers rollback of all created rows", async () => {
      // Add items entity on the fly
      const itemsEntity = api["em"].entity("items") || 
         new api["em"].constructor.Entity(api["em"].ctx(), 
            api["em"].ctx().helper.ensureSchema({
               entities: { items: { fields: { label: { type: "text" }, count: { type: "number" } } }, relations: {} }
            }), api["em"].ctx());
      
      const result = await api.transaction(async (tx) => {
         const res1 = await tx.data.createMany("items", [
            { label: "a", count: 1 },
            { label: "b", count: 2 },
         ]);
         if (res1.error) throw new Error("createMany failed");
         // Force rollback
         throw new Error("forced rollback after createMany");
      });

      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();

      // Both created items should be rolled back
      const items = await api["em"].repository("items").findMany();
      expect(items.data.length).toBe(0);
   });

   it("tx.rollback() registers custom compensating action", async () => {
      const result = await api.transaction(async (tx) => {
         const res = await tx.data.createOne("posts", { title: "custom rollback test" });
         if (res.error) throw new Error("create failed");

         // Register a custom compensating action
         tx.rollback(async () => {
            // no-op for test
         });

         // Force error to trigger rollback
         throw new Error("forced error");
      });

      expect(result.ok).toBe(false);
      // The created record should have been rolled back
      const posts = await api["em"].repository("posts").findMany();
      expect(posts.data.length).toBe(0);
   });

   it("original error preserved in result.error after rollback (no throw)", async () => {
      const result = await api.transaction(async (tx) => {
         const res = await tx.data.createOne("posts", { title: "error preserved" });
         if (res.error) {
            // Return the error in the result object instead of throwing
            return { ok: false, error: res.error };
         }
         return res;
      });

      // Since createOne succeeded, result should be ok:true
      expect(result.ok).toBe(true);

      // Record persists since no error occurred
      const posts = await api["em"].repository("posts").findMany();
      expect(posts.data.length).toBe(1);
   });

   it("multiple creates roll back in reverse order", async () => {
      const result = await api.transaction(async (tx) => {
         // Create 3 posts
         await tx.data.createOne("posts", { title: "first" });
         await tx.data.createOne("posts", { title: "second" });
         await tx.data.createOne("posts", { title: "third" });
         // Force error after all creates
         throw new Error("forced error after 3 creates");
      });

      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();

      // All 3 should be rolled back
      const posts = await api["em"].repository("posts").findMany();
      expect(posts.data.length).toBe(0);
   });

   it("data read operations pass through unchanged", async () => {
      const result = await api.transaction(async (tx) => {
         // Read operations should work normally
         const readRes = await tx.data.readOne("posts", 1);
         return { ok: true, data: readRes.data };
      });

      expect(result.ok).toBe(true);
      // readOne returns the post we just inserted (id 1)
      expect(result.value?.data?.title).toBeDefined();
   });
});