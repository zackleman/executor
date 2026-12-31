import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "hosted-tool-call-walk",
  kind: "invariant",
  tests: {
    "finds-what-one-query-finds": {
      title:
        "Activity's list, read a few calls at a time, holds the calls one query over the whole log finds, in the same order",
      invariant: "activity-list-steps-find-every-match",
    },
  },
} as const satisfies TestFile;
