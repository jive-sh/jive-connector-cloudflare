import { connector } from "./connector";

export const { get, list, getObject, listObjects, create, update, remove } = connector.resourceType("bucket");
