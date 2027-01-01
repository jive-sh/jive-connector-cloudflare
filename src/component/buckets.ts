import { connector } from "./connector";

export const { get, list, getObject, listObjects, putObject, removeObject, create, update, remove, resolve } = connector.resourceType("bucket");
