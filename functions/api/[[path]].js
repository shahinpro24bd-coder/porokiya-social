import { handleRequest } from "../_lib/app.js";

export const onRequest = (context) => handleRequest(context.request, context.env, context);
