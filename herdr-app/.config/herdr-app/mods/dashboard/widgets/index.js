// Every widget a layout block can name with props.widget. Contract: README.md.

import { demo, demoLlm } from "./demo.js";
import { tasks } from "./tasks.js";

export const WIDGETS = Object.fromEntries([tasks, demo, demoLlm].map(w => [w.id, w]));
