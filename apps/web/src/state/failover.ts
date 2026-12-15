import { createFailoverEnvironmentAtoms } from "@t3tools/client-runtime/state/failover";

import { connectionAtomRuntime } from "../connection/runtime";

export const failoverEnvironment = createFailoverEnvironmentAtoms(connectionAtomRuntime);
