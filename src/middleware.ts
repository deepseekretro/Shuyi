import { defineMiddleware } from "astro:middleware";
import { initializePreprocessing } from "@/lib/translations";

let recoveryStarted = false;

export const onRequest = defineMiddleware(async (_context, next) => {
  if (!recoveryStarted) {
    recoveryStarted = true;
    // Recover interrupted preprocessing jobs once per server process without
    // delaying the first request. Book APIs also await this lazily, so a
    // failed recovery is retried on the next call.
    void initializePreprocessing().catch((error) => {
      recoveryStarted = false;
      console.error("[preprocess] startup recovery failed", error);
    });
  }
  return next();
});
