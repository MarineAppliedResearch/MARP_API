/**
 * A dive's video is found on Jellyfin by its name (#405, R19).
 *
 * Jellyfin item ids change, so MARP never relies on the one stored in `videos`: the recording's
 * name goes through the API's own lookup (`resolveVideo`), as Mosaic and the thumbnails do. A
 * recording with no stored id was invisible to the cleaning map's video and to the video reader.
 * Only Jellyfin and the database are stood in for. Made-up names and times only (R18).
 */

'use strict';

const db = require('../model');
const jellyfinRepository = require('../repository/jellyfin.repository');
const service = require('../service/positional.service');

const EPOCH_2000 = 946684800;
const START = new Date(Date.UTC(2030, 0, 2, 16, 0, 0));
const second = START.getTime() / 1000 - EPOCH_2000 + 600; // ten minutes into the recording

afterEach(() => jest.restoreAllMocks());

/** The database answering: the dive exists, and one recording of the given name and stored id. */
function oneRecording(name, storedId) {
    const sqls = [];
    jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql) => {
        sqls.push(sql);
        if (/FROM dives/.test(sql)) return [{ id: 1 }];
        return [{ video_source: name, jellyfin_item_id: storedId, recorded_start: START, start_source: 'file-name' }];
    });
    return sqls;
}

test('a recording with no stored Jellyfin id is found by its name, and plays from the id the lookup gives', async () => {
    const name = '20300102_160000_Fwd.mp4';
    const sqls = oneRecording(name, null);
    const search = jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ item: { id: 'found-by-name' }, score: 100 });
    jest.spyOn(jellyfinRepository, 'getVideoFrameRate').mockResolvedValue({ realFrameRate: 25 });
    const getItem = jest.spyOn(jellyfinRepository, 'getItem').mockResolvedValue({ runtimeTicks: 3600 * 1e7 });

    const found = await service.videoAt(1, second);

    expect(search.mock.calls[0][0]).toBe(name);
    expect(getItem.mock.calls[0][0]).toBe('found-by-name');
    expect(found.videos).toHaveLength(1);
    expect(found.videos[0]).toMatchObject({ videoSource: name, jellyfinItemId: 'found-by-name' });
    // The stored id is not even read: it is not what finds the video.
    expect(sqls.some((s) => /jellyfin_item_id/.test(s))).toBe(false);
});

test('a stored id is never used: a name Jellyfin cannot match is not played', async () => {
    oneRecording('20300102_170000_Fwd.mp4', 'stale-id');
    jest.spyOn(jellyfinRepository, 'resolveVideoSource').mockResolvedValue({ item: { id: 'someone-else' }, score: 40 });
    const getItem = jest.spyOn(jellyfinRepository, 'getItem');

    const found = await service.videoAt(1, second);

    expect(getItem).not.toHaveBeenCalled();
    expect(found.videos).toEqual([]);
});
