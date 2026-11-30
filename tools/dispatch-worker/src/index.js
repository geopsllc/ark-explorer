// Starts the explorer's Deploy workflow on a schedule, once per branch in REFS (ark-mainnet and
// mainsail: each branch has its own deploy.yml and site). Every ref is tried; if any dispatch
// fails it throws afterwards, so it shows as an error in the Worker's cron event log in the
// Cloudflare dashboard.
export default {
  async scheduled(event, env) {
    const refs = (env.REFS ?? env.REF ?? "").split(",").map((r) => r.trim()).filter(Boolean);
    const failed = [];
    for (const ref of refs) {
      const res = await fetch(
        `https://api.github.com/repos/${env.REPO}/actions/workflows/${env.WORKFLOW}/dispatches`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "ark-explorer-dispatch",
          },
          body: JSON.stringify({ ref }),
        },
      );
      if (res.status === 204) console.log(`dispatched ${env.WORKFLOW} on ${ref} (cron ${event.cron})`);
      else failed.push(`${ref}: ${res.status} ${await res.text()}`);
    }
    if (failed.length) throw new Error(`dispatch failed: ${failed.join("; ")}`);
  },
};
