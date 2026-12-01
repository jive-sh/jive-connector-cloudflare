import { defineSchema } from "convex/server";
import { connectionTables } from "jive-abstract-connector";

// The component's own tables; an installing app cannot read them except through the component's functions.
export default defineSchema({ ...connectionTables });
