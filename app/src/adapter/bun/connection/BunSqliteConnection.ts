import { Database } from "bun:sqlite";
import {
   genericSqlite,
   type GenericSqliteConnection,
   type GenericSqliteConnectionConfig,
} from "bknd";
import { defaultIsQuery } from "kysely-generic-sqlite";
import { omitKeys } from "bknd/utils";

export type BunSqliteConnection = GenericSqliteConnection<Database>;
export type BunSqliteConnectionConfig = Omit<
   GenericSqliteConnectionConfig<Database>,
   "name" | "supports"
> &
   ({ database?: Database; url?: never } | { url?: string; database?: never });

export function bunSqlite(config?: BunSqliteConnectionConfig) {
   let db: Database | undefined;
   if (config) {
      if ("database" in config && config.database) {
         db = config.database;
      } else if (config.url) {
         db = new Database(config.url);
      }
   }

   if (!db) {
      db = new Database(":memory:");
   }

   return genericSqlite(
      "bun-sqlite",
      db,
      (utils) => {
         const getStmt = (sql: string) => db.prepare(sql);

         const isQuery = (sql: string, node: any) => {
            if (defaultIsQuery(sql, node)) return true;
            // kysely-generic-sqlite v2's defaultIsQuery doesn't recognize
            // `sql` tagged templates (RawNode) as queries, so treat them as reads.
            return node?.kind === "RawNode";
         };

         return {
            db,
            query: utils.buildQueryFn({
               isQuery,
               all: (sql, parameters) => getStmt(sql).all(...(parameters || [])),
               run: (sql, parameters) => {
                  const { changes, lastInsertRowid } = getStmt(sql).run(...(parameters || []));
                  return {
                     insertId: utils.parseBigInt(lastInsertRowid),
                     numAffectedRows: utils.parseBigInt(changes),
                  };
               },
            }),
            close: () => db.close(),
         };
      },
      omitKeys(config ?? ({} as any), ["database", "url", "name", "supports"]),
   );
}
