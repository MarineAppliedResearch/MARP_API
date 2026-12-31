/**
 * Which files are arranged together. Kinds that share a size limit, or are parts of one thing,
 * are always on the same servers.
 *
 * @module service/file-servers/groups
 */

'use strict';

const GROUPS = {
    'raw-files': { label: 'Raw ROV files', kinds: ['raw-files'] },
    models: { label: 'Models', kinds: ['models'] },
    datasets: { label: 'Datasets', kinds: ['datasets', 'dataset-crops'] },
    'gpu-files': { label: 'GPU results', kinds: ['gpu-files'] },
    'worker-files': { label: 'GPU worker versions', kinds: ['worker-files'] },
    'review-pictures': { label: 'Review pictures', kinds: ['thumbnails', 'full-frames'], limited: true },
    'species-pictures': { label: 'Species pictures', kinds: ['species-pictures'] },
    // The video at each 60 second substrate record (#418): kept for good, so backed up.
    screenshots: { label: 'Screenshots', kinds: ['screenshots'] },
    'map-tiles': { label: 'Map tiles', kinds: ['map-tiles'], limited: true },
};
const GROUP_OF = new Map(Object.entries(GROUPS).flatMap(([name, { kinds }]) => kinds.map((kind) => [kind, name])));

module.exports = { GROUPS, groupOf: (kind) => GROUP_OF.get(kind) || kind };
