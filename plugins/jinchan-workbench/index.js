import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const inject = ['connection', 'workspaceRegistry'];

// Session logs and titles stay in DSH. A dedicated durable workspace per
// function supplies membership; browser storage only remembers navigation.
const catalog = [
  { id: 'general', name: '通用助手', description: '问答 · 分析 · 规划', icon: 'chat', preset: 'jinchan-general' },
  { id: 'writing', name: '文案创作', description: '起草 · 改写 · 润色', icon: 'pen', preset: 'jinchan-writing' },
];

export async function apply(ctx) {
  const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
  const features = [];
  for (const feature of catalog) {
    const cwd = join(home, 'state', 'jinchan-workbench', feature.id);
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const workspace = await ctx.workspaceRegistry.create(cwd, feature.name);
    features.push({ ...feature, cwd: workspace.path, workspaceId: workspace.id });
  }
  // The connection gateway authenticates these routes as the local owner.
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/jinchan/functions',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => Response.json({ features }, {
      headers: { 'Cache-Control': 'no-store' },
    }),
  }));
}
