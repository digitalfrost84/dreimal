import { defineChannelPluginEntry } from 'openclaw/plugin-sdk/channel-core';

import { setThreemaCoreRuntime, threemaCorePlugin } from './src/channel.ts';

export default defineChannelPluginEntry({
    id: 'dreimal',
    name: 'Dreimal (Threema 2.0)',
    description:
        'Self-hosted Threema 2.0 Multi-Device channel plugin backed by isolated local Dreimal daemons (Mode A personal assist + Mode B dedicated bot profiles).',
    plugin: threemaCorePlugin,
    setRuntime: setThreemaCoreRuntime,
});

export { threemaCorePlugin, setThreemaCoreRuntime } from './src/channel.ts';
export { ThreemaCoreClient } from './src/client.ts';
export { markdownToThreema, chunkThreemaText } from './src/markdown-to-threema.ts';
export {
    resolveThreemaCoreAccount,
    listThreemaCoreAccountIds,
    evaluateInboundAccess,
    normalizeThreemaTarget,
} from './src/config.ts';
