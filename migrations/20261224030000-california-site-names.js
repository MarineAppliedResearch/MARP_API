'use strict';

/**
 * Names for California MPA survey sites, taken from the published reports (#408).
 *
 * - Channel Islands sites: each site's own name, from the Channel Islands 2008 annual
 *   report, Tables 1 and 6 (Harris Point SMR, Castle Rock ...).
 * - Other statewide sites: the study area each code is listed under in the 2016 statewide
 *   report's cruise summaries, plus SMR, SMCA or Reference where the site table says which.
 * - North Coast sites: the study areas of the North Coast 2017 final report, Table 1.
 *
 * A site that already has a name keeps it; a name equal to the code counts as none.
 * A code not yet in the table is added with its name, so a fresh database has the names
 * before any import arrives. seed-data/position-data/sites.json carries the same names,
 * because its loader rewrites a site's name from that file.
 */
const NAMES = [
    ["AB1", "Albion"],
    ["AB2", "Albion"],
    ["AI1", "Anacapa Island SMCA"],
    ["AI3", "Anacapa Island SMR"],
    ["AI4", "Anacapa Island"],
    ["AI5", "Anacapa Island"],
    ["AN1", "Año Nuevo"],
    ["AN2", "Año Nuevo"],
    ["AS1", "Asilomar"],
    ["AS2", "Asilomar"],
    ["AS4", "Asilomar"],
    ["BB1", "Bodega Bay SMR"],
    ["BB2", "Bodega Bay SMCA"],
    ["BB3", "Bodega Bay Reference"],
    ["BB4", "Bodega Bay Reference"],
    ["BB5", "Bodega Bay SMCA"],
    ["BC1", "Big Creek"],
    ["BC2", "Big Creek"],
    ["BC3", "Big Creek"],
    ["BC4", "Big Creek"],
    ["BC5", "Big Creek"],
    ["BC6", "Big Creek"],
    ["BC7", "Big Creek"],
    ["CA1", "San Diego"],
    ["CA2", "San Diego"],
    ["CA3", "San Diego"],
    ["CB1", "Cabrillo"],
    ["CB2", "Cabrillo"],
    ["CC1", "Crescent City"],
    ["CC2", "Crescent City"],
    ["CI1", "Catalina Island"],
    ["CI2", "Catalina Island"],
    ["CI3", "Catalina Island"],
    ["CI4", "Catalina Island"],
    ["CI5", "Catalina Island"],
    ["CP2", "Campus Point & Naples Reef"],
    ["CP3", "Campus Point & Naples Reef"],
    ["CP4", "Campus Point & Naples Reef"],
    ["DP1", "Duxbury Point"],
    ["EU2", "Eureka"],
    ["EU3", "Eureka"],
    ["FI1", "Farallon Islands Reference"],
    ["FI3", "Farallon Islands SMR/SMCA"],
    ["FI5", "Farallon Islands SMCA"],
    ["FI6", "Farallon Islands Reference"],
    ["FR1", "Fort Ross"],
    ["MB1", "Morro Bay"],
    ["MB2", "Morro Bay"],
    ["MB3", "Morro Bay"],
    ["MB4", "Morro Bay"],
    ["MC1", "Mattole Canyon"],
    ["MC2", "Mattole Canyon"],
    ["MK1", "MacKerricher"],
    ["MK3", "MacKerricher"],
    ["MN1", "Montara SMR"],
    ["MN2", "Montara SMR"],
    ["MN3", "Montara SMR"],
    ["NR1", "Campus Point & Naples Reef"],
    ["NY1", "Noyo"],
    ["PA1", "Point Arena SMR/SMCA"],
    ["PA2", "Point Arena Reference"],
    ["PB2", "Point Buchon"],
    ["PB5", "Point Buchon"],
    ["PC3", "Point Conception"],
    ["PC5", "Point Conception"],
    ["PC6", "Point Conception"],
    ["PC7", "Point Conception"],
    ["PC8", "Point Conception"],
    ["PC9", "Point Conception"],
    ["PD1", "Point Dume"],
    ["PD2", "Point Dume"],
    ["PD5", "Point Dume"],
    ["PD6", "Point Dume"],
    ["PG1", "Pacific Grove"],
    ["PG2", "Pacific Grove"],
    ["PIE1", "Piedras Blancas"],
    ["PIE2", "Piedras Blancas"],
    ["PL1", "Point Lobos"],
    ["PL11", "Point Lobos Reference"],
    ["PL4", "Point Lobos SMR"],
    ["PL7", "Point Lobos SMR"],
    ["PP1", "Pillar Point SMCA"],
    ["PP2", "Pillar Point Reference"],
    ["PP3", "Pillar Point Reference"],
    ["PRL1", "Portuguese Ledge"],
    ["PRL2", "Portuguese Ledge SMCA"],
    ["PRL3", "Portuguese Ledge Reference"],
    ["PS2", "Point Sur SMCA/SMR"],
    ["PS3", "Point Sur SMCA"],
    ["PS5", "Point Sur Reference"],
    ["PSG1", "Point St. George SMCA"],
    ["PSG2", "Point St. George Reference"],
    ["PSG3", "Point St. George"],
    ["PSG4", "Point St. George"],
    ["PVP1", "Palos Verdes"],
    ["PVP3", "Palos Verdes"],
    ["RR1", "Reading Rock SMR"],
    ["RR2", "Reading Rock"],
    ["RR3", "Reading Rock"],
    ["RR4", "Reading Rock"],
    ["SB2", "Santa Barbara"],
    ["SB3", "Santa Barbara"],
    ["SB5", "Santa Barbara"],
    ["SBI1", "Santa Barbara Island"],
    ["SBI4", "Santa Barbara Island"],
    ["SBI6", "Santa Barbara Island"],
    ["SBI7", "Santa Barbara Island"],
    ["SBK1", "South Bank"],
    ["SBK2", "South Bank"],
    ["SBR4", "Santa Barbara"],
    ["SC1", "South Cape Mendocino"],
    ["SC2", "South Cape Mendocino"],
    ["SC3", "South Cape Mendocino"],
    ["SCI-2", "Gull Island SMR"],
    ["SG1", "Scorpion Point"],
    ["SG2", "Scorpion Point"],
    ["SL1", "Sea Lion Gulch Reference"],
    ["SL2", "Sea Lion Gulch SMR"],
    ["SL3", "Sea Lion Gulch"],
    ["SL4", "Sea Lion Gulch"],
    ["SLJ1", "San Diego"],
    ["SLJ2", "San Diego"],
    ["SLJ3", "San Diego"],
    ["SLJ4", "San Diego"],
    ["SLJ5", "San Diego"],
    ["SMI-1", "Harris Point SMR"],
    ["SMI-2", "Castle Rock"],
    ["SP1", "San Pedro"],
    ["SP3", "San Pedro"],
    ["SQ3", "Soquel Canyon"],
    ["SRI-2", "Carrington Point SMR"],
    ["SRI-3", "Rodes Reef"],
    ["SRI-6", "East Point"],
    ["SRI-7", "Cluster Point"],
    ["SRI-8", "South Point SMR"],
    ["ST1", "Stewarts Point"],
    ["SW2", "San Diego"],
    ["SW3", "San Diego"],
    ["SW4", "San Diego"],
    ["SW6", "San Diego"],
    ["SW7", "San Diego"],
    ["TM1", "Ten Mile SMR"],
    ["TM2", "Ten Mile Reference"],
    ["TM3", "Ten Mile"],
    ["TO1", "Tolo Bank"],
    ["TO2", "Tolo Bank"],
    ["TO3", "Tolo Bank"],
    ["TP1", "Tomales Point"],
];

module.exports = {
    async up(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            for (const [code, name] of NAMES) {
                await queryInterface.sequelize.query(
                    `INSERT INTO sites (code, name, created_at, updated_at) VALUES (:code, :name, NOW(), NOW())
                     ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, updated_at = NOW()
                      WHERE sites.name IS NULL OR sites.name = sites.code`,
                    { replacements: { code, name }, transaction });
            }
        });
    },

    // Takes the names off again; sites this added stay, since lines may point at them by now.
    async down(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            for (const [code, name] of NAMES) {
                await queryInterface.sequelize.query('UPDATE sites SET name = NULL WHERE code = :code AND name = :name',
                    { replacements: { code, name }, transaction });
            }
        });
    },
};

// For the test that keeps these and seed-data/position-data/sites.json in step.
module.exports.NAMES = NAMES;
