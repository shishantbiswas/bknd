import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "core/test/utils";
import { getDummyConnection } from "../helper";
import * as proto from "../../src/data/prototype";

const { dummyConnection, afterAllCleanup } = getDummyConnection();
afterAll(async () => {
   await afterAllCleanup();
});

let app: Awaited<ReturnType<typeof createApp>>;
let api: any;

beforeAll(async () => {
   const schema = proto.em({
      posts: proto.entity("posts", { title: proto.text() }),
   });
   app = createApp({
      config: {
         data: schema.toJSON(),
      },
      connection: dummyConnection,
   });
   await app.build();
   api = app.getApi();
});

async function countPosts() {
   const res = await app.em.repository("posts").findMany();
   return res.data.length;
}

describe("api.data.createTransaction (server-controlled)", () => {
   it("happy path: createOne persists a record and returns real data", async () => {
      const before = await countPosts();
      const tx = await api.data.createTransaction();

      const res = await tx.data.createOne("posts", { title: "hello transaction" });
      expect(res.ok).toBe(true);
      expect(res.data?.id).toBeDefined();
      expect(res.data?.title).toBe("hello transaction");

      const commit = await tx.commit();
      expect(commit.ok).toBe(true);

      expect(await countPosts()).toBe(before + 1);
   });

   it("createMany persists multiple records", async () => {
      const before = await countPosts();
      const tx = await api.data.createTransaction();

      const res = await tx.data.createMany("posts", [{ title: "a" }, { title: "b" }]);
      expect(res.ok).toBe(true);
      expect(Array.isArray(res.data)).toBe(true);
      expect(res.data?.length).toBe(2);

      await tx.commit();
      expect(await countPosts()).toBe(before + 2);
   });

   it("updateOne persists an update", async () => {
      const created = await app.em.mutator("posts").insertOne({ title: "old" });
      const id = created.data.id;

      const tx = await api.data.createTransaction();
      const res = await tx.data.updateOne("posts", id, { title: "new" });
      expect(res.ok).toBe(true);
      expect(res.data?.title).toBe("new");

      await tx.commit();
      const post = await app.em.repository("posts").findId(id);
      expect(post.data?.title).toBe("new");
   });

   it("deleteOne removes a record", async () => {
      const created = await app.em.mutator("posts").insertOne({ title: "bye" });
      const id = created.data.id;

      const tx = await api.data.createTransaction();
      const res = await tx.data.deleteOne("posts", id);
      expect(res.ok).toBe(true);

      await tx.commit();
      const post = await app.em.repository("posts").findId(id);
      expect(post.data).toBeUndefined();
   });

   it("rollback undoes all changes", async () => {
      const before = await countPosts();

      const tx = await api.data.createTransaction();
      await tx.data.createOne("posts", { title: "will be rolled back" });

      const result = await tx.rollback();
      expect(result.ok).toBe(true);
      // The created record was rolled back by the server transaction
      expect(await countPosts()).toBe(before);
   });

   it("rollback restores updated records", async () => {
      const created = await app.em.mutator("posts").insertOne({ title: "original" });
      const id = created.data.id;

      const tx = await api.data.createTransaction();
      await tx.data.updateOne("posts", id, { title: "updated" });
      await tx.rollback();

      const post = await app.em.repository("posts").findId(id);
      expect(post.data?.title).toBe("original");
   });

   it("rollback re-inserts deleted records", async () => {
      const created = await app.em.mutator("posts").insertOne({ title: "to be deleted" });
      const id = created.data.id;
      const before = await countPosts();

      const tx = await api.data.createTransaction();
      await tx.data.deleteOne("posts", id);
      await tx.rollback();

      expect(await countPosts()).toBe(before);
      const found = await app.em.repository("posts").findMany({ where: { title: "to be deleted" } });
      expect(found.data.length).toBeGreaterThan(0);
   });

   it("multiple steps execute in one server transaction", async () => {
      const before = await countPosts();
      const tx = await api.data.createTransaction();

      await tx.data.createOne("posts", { title: "step1" });
      await tx.data.createOne("posts", { title: "step2" });
      await tx.data.deleteWhere("posts", { title: "step1" });

      await tx.commit();

      // step1 created then deleted → net +1 (step2 remains)
      expect(await countPosts()).toBe(before + 1);
   });

   it("step on unknown transaction returns 404", async () => {
      const tx = await api.data.createTransaction();
      await tx.commit(); // commit first so the transaction is gone

      // Try to use the same tx after commit - should fail
      const res = await tx.data.createOne("posts", { title: "after commit" });
      expect(res.ok).toBe(false);
   });
});
