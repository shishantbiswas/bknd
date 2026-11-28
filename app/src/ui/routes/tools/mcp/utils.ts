import { compileSchema } from "json-schema-library";

export function getTemplate(schema: object) {
   if (!schema || schema === undefined || schema === null) return undefined;

   const lib = compileSchema(schema as any) as any;
   return lib.getTemplate?.(undefined, schema);
}
