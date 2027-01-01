// Every widget a layout block can name with props.widget. Contract: README.md.

import { demo, demoLlm } from "./demo.js";
import { attention } from "./attention.js";

export const WIDGETS = Object.fromEntries([attention, demo, demoLlm].map(w => [w.id, w]));
