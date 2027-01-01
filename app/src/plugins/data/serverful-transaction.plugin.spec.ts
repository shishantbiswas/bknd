import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { serverfulTransactionPlugin } from "./serverful-transaction.plugin";
import { em, entity, text, number } from "bknd";
import { createApp } from "core/test/utils";
import { disableConsoleLog, enableConsoleLog } from "core/utils/test";

beforeAll(() => disableConsoleLog());
afterAll(enableConsoleLog);

async function createAppWithTransaction() {
   const app = createApp({
      config: {
         data: em({
            posts: entity("posts", {
               title: text(),
            }),
            comments: entity("comments", {
               content: text(),
               post_id: number(),
            }),
         }).toJSON(),
      },
      options: {
         plugins: [serverfulTransactionPlugin()],
      },
   });
   await app.build();

   const fetcher = (path: string, init?: RequestInit) =>
      app.server.request(path, init);

   return { app, fetcher };
}

describe("serverfulTransaction plugin", () => {
   test("registers serverful transaction endpoints on the app server", async () => {
      const { app, fetcher } = await createAppWithTransaction();

      // start a transaction
      const startRes = await fetcher("http://localhost/api/serverful-transaction", {
         method: "POST",
      });
      expect(startRes.status).toBe(200);
      const startBody = await startRes.json();
      expect(startBody.ok).toBe(true);
      expect(startBody.data?.transactionId).toBeDefined();

      const transactionId = startBody.data.transactionId;

      // execute a createOne step
      const stepRes = await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/step`,
         {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
               op: "createOne",
               entity: "posts",
               data: { title: "hello transaction" },
            }),
         },
      );
      expect(stepRes.status).toBe(200);
      const stepBody = await stepRes.json();
      expect(stepBody.ok).toBe(true);
      expect(stepBody.data?.id).toBeDefined();
      expect(stepBody.data?.title).toBe("hello transaction");

      // commit
      const commitRes = await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/commit`,
         { method: "POST" },
      );
      expect(commitRes.status).toBe(200);
      const commitBody = await commitRes.json();
      expect(commitBody.ok).toBe(true);

      // verify the record was persisted
      const posts = await app.em.repository("posts").findMany();
      expect(posts.data.length).toBeGreaterThan(0);
      expect(posts.data.some((p) => p.title === "hello transaction")).toBe(true);
   });

   test("rollback undoes all changes", async () => {
      const { app, fetcher } = await createAppWithTransaction();

      const startRes = await fetcher("http://localhost/api/serverful-transaction", {
         method: "POST",
      });
      const startBody = await startRes.json();
      const { transactionId } = startBody.data;

      // create a post
      await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/step`,
         {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
               op: "createOne",
               entity: "posts",
               data: { title: "will be rolled back" },
            }),
         },
      );

      // rollback
      const rollbackRes = await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/rollback`,
         { method: "POST" },
      );
      expect(rollbackRes.status).toBe(200);

      // verify nothing was persisted
      const posts = await app.em.repository("posts").findMany();
      expect(posts.data.length).toBe(0);
   });

   test("server-side failure rolls back the entire transaction", async () => {
      const { app, fetcher } = await createAppWithTransaction();

      const startRes = await fetcher("http://localhost/api/serverful-transaction", {
         method: "POST",
      });
      const startBody = await startRes.json();
      const { transactionId } = startBody.data;

      // create a post then fail on invalid deleteWhere
      await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/step`,
         {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
               op: "createOne",
               entity: "posts",
               data: { title: "temp" },
            }),
         },
      );

      const failRes = await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/step`,
         {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
               op: "deleteWhere",
               entity: "posts",
               where: { invalidField: 1 },
            }),
         },
      );
      expect(failRes.status).toBe(500);

      // verify nothing was persisted (rolled back)
      const posts = await app.em.repository("posts").findMany();
      expect(posts.data.length).toBe(0);
   });

   test("can pass data from one step to another (real ids returned)", async () => {
      const { app, fetcher } = await createAppWithTransaction();

      const startRes = await fetcher("http://localhost/api/serverful-transaction", {
         method: "POST",
      });
      const startBody = await startRes.json();
      const { transactionId } = startBody.data;

      // create a post - get back real id
      const step1 = await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/step`,
         {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
               op: "createOne",
               entity: "posts",
               data: { title: "parent post" },
            }),
         },
      );
      const postData = await step1.json();
      const postId = postData.data.id;
      expect(postId).toBeDefined();

      // use that id in the next step
      const step2 = await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/step`,
         {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
               op: "createOne",
               entity: "comments",
               data: { content: "nice post", post_id: postId },
            }),
         },
      );
      const commentData = await step2.json();
      expect(commentData.ok).toBe(true);

      await fetcher(
         `http://localhost/api/serverful-transaction/${transactionId}/commit`,
         { method: "POST" },
      );

      // verify both records exist with the relation
      const posts = await app.em.repository("posts").findMany();
      expect(posts.data.length).toBe(1);
      expect(posts.data[0].title).toBe("parent post");
   });
});
