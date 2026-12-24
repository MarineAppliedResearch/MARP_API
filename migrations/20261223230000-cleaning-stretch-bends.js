'use strict';
/**
 * Bends in a removal's fill (#405, 2026-12-23). A removed stretch is refilled with a straight line
 * between the good points either side; `via` holds the points the person bent that line through,
 * in UTM ([{x, y}, ...], the dive's zone), so every run draws the same curve. NULL is a straight line.
 *
 * @fileoverview Migration for bend points on cleaning stretches.
 * @module migrations/cleaning-stretch-bends
 */

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.addColumn('cleaning_stretches', 'via', { type: Sequelize.JSONB, allowNull: true });
    },

    async down(queryInterface) {
        await queryInterface.removeColumn('cleaning_stretches', 'via');
    },
};
