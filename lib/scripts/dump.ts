import { createWriteStream } from "node:fs";
import { finished } from "node:stream/promises";
import pLimit from "p-limit";

import { POLITELib } from "../clients/politelib";
import "dotenv/config";

const outPath = process.argv[2] ?? "dump.jsonl";
const out = createWriteStream(outPath);

const emit = (type: string, data: unknown) => void out.write(JSON.stringify({ type, data }) + "\n");

const limit = pLimit(8);

const pl = new POLITELib({
  d2lSessionVal: process.env.D2L_SESSION_VAL!,
  d2lSecureSessionVal: process.env.D2L_SECURE_SESSION_VAL!,
  domain: process.env.DOMAIN!,
  fetch: (input, init) => limit(() => fetch(input, init)),
});

const [user, institution, modules] = await Promise.all([pl.getUser(), pl.getInstitution(), pl.getModules()]);
const semesters = await pl.getSemesters(modules.map((m) => m.id));
emit("user", user);
emit("institution", institution);
for (const [i, module] of modules.entries()) {
  emit("module", { ...module, semesterId: semesters[i]!.id });
}
for (const semester of new Map(semesters.map((s) => [s.id, s])).values()) emit("semester", semester);

await Promise.all(
  modules.map(async ({ id: moduleId }) => {
    await Promise.all([
      pl.getModuleActivities({ moduleId }).then((activities) => {
        for (const activity of activities) emit("activity", activity);
      }),
      pl.getQuizzes({ moduleId }).then((quizzes) => {
        for (const quiz of quizzes) emit("quiz", quiz);
      }),
      pl.getSubmissionDropboxes({ moduleId }).then((dropboxes) =>
        Promise.all(
          dropboxes.map(async (dropbox) => {
            emit("dropbox", dropbox);
            const submissions = await pl.getSubmissions({
              moduleId,
              dropboxId: dropbox.id,
              organizationId: institution.id,
            });
            for (const submission of submissions) emit("submission", submission);
          }),
        ),
      ),
    ]);
  }),
);

out.end();
await finished(out);
console.log(`Wrote ${outPath}`);
