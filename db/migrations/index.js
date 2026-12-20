// The migration list, in order. To add one: create NNN_name.js exporting
// { version, up(db) } and append it here (SPEC.md §6.2). Versions are 1..N.
import * as m1 from "./001_init.js";
import * as m2 from "./002_code_history.js";
import * as m3 from "./003_photo.js";
import * as m4 from "./004_item_photos.js";
import * as m5 from "./005_thanks_and_sale.js";
import * as m6 from "./006_api_tokens.js";
import * as m7 from "./007_leases.js";
import * as m8 from "./008_kiosk_scope.js";
import * as m9 from "./009_members.js";
import * as m10 from "./010_photo_position.js";
import * as m11 from "./011_events.js";
import * as m12 from "./012_planner.js";
import * as m13 from "./013_planner_last.js";

export default [m1, m2, m3, m4, m5, m6, m7, m8, m9, m10, m11, m12, m13].sort((a, b) => a.version - b.version);
