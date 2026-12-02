import { connector } from "./connector";

export const { store, status, ofOrganization, forOrganization, types, forget, allow, issue, sealedOf, beginRefresh, releaseRefresh, reseal } = connector.connection;
export const connect: typeof connector.connection.connect = connector.connection.connect;
export const connectShared: typeof connector.connection.connectShared = connector.connection.connectShared;
export const disconnect: typeof connector.connection.disconnect = connector.connection.disconnect;
export const authorized: typeof connector.connection.authorized = connector.connection.authorized;
