/**
 * Permission presets: a set of keys the admin page's Permissions dialog can tick in one go (#418).
 *
 * A preset only fills the tick boxes; what is saved is still the boxes, so a person can be given
 * a preset and one more key. The browser tests sign in as an account holding exactly a preset's
 * keys, which is what keeps a preset honest when a screen starts calling a new route.
 *
 * Browser global `PermissionPresets`, or CommonJS for the tests.
 *
 * @module dashboard/permission-presets
 */
(function (root) {
    'use strict';

    const PRESETS = Object.freeze([
        {
            name: 'Biologist',
            description: 'Annotate video in Start work: create projects and sessions, record and edit observations, draw boxes.',
            keys: Object.freeze([
                'projects:read', 'projects:write',      // pick a project, or type a new one in
                'sessions:read', 'sessions:write',      // start, resume and correct sessions
                'observations:read', 'observations:write', // the video, the map, the data screen and every record
                'species:read',                         // the picker's lists and layouts
                'keyframes:read', 'keyframes:write',    // boxes drawn on the video page
            ]),
        },
    ]);

    const api = { PRESETS };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.PermissionPresets = api;
}(typeof self !== 'undefined' ? self : this));
