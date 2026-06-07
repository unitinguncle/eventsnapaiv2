'use strict';

/**
 * src/db/seed.js  (v2)
 * UNCHANGED from original.
 * Seeds the default admin user on first boot if none exists.
 * Called non-blocking from app.js on startup.
 */

const bcrypt = require('bcrypt');
const db = require('./client');

async function seedAdminUser() {
    try {
        const existing = await db.query(
            "SELECT id FROM users WHERE role='admin' LIMIT 1"
        );
        if (existing.rows.length > 0) return; // admin already exists

        const username = process.env.ADMIN_USERNAME || 'admin';
        const password = process.env.ADMIN_PASSWORD || 'admin123';
        const displayName = process.env.ADMIN_DISPLAYNAME || 'Administrator';

        const hash = await bcrypt.hash(password, 12);
        await db.query(
            `INSERT INTO users (username, password_hash, display_name, role)
       VALUES ($1, $2, $3, 'admin')
       ON CONFLICT (username) DO NOTHING`,
            [username, hash, displayName]
        );

        console.log(`[seed] Admin user created: username="${username}" — change password immediately`);
    } catch (err) {
        // Table may not exist yet on very first boot before migrations run
        if (err.code === '42P01') {
            console.warn('[seed] users table not found — schema not yet applied');
            return;
        }
        throw err;
    }
}

module.exports = { seedAdminUser };