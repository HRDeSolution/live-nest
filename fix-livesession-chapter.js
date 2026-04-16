/**
 * Check and fix LiveSession chapter mapping
 * 
 * This script checks if LiveSession records have proper contents_idx and chapter_number set
 * and provides the SQL to fix them.
 * 
 * Usage:
 *   node fix-livesession-chapter.js
 */

const mysql = require('mysql2/promise');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '.env') });

const DB_CONFIG = {
  host: '192.168.11.75',
  user: 'root',
  password: 'hrdlms1234!@#$',
  database: 'hrd',
  port: 3306,
};

async function main() {
  console.log('='.repeat(60));
  console.log('LiveSession Chapter Mapping Check');
  console.log('='.repeat(60));
  console.log(`Database: ${DB_CONFIG.database}@${DB_CONFIG.host}`);
  console.log('');

  let connection;
  
  try {
    connection = await mysql.createConnection(DB_CONFIG);
    console.log('Connected to MySQL\n');
    
    // 1. Check LiveSession records missing chapter mapping
    const [sessions] = await connection.execute(`
      SELECT ls.id, ls.course_pk, ls.title, ls.schedule_at, ls.mongo_meeting_id,
             ls.contents_idx, ls.chapter_number,
             c.LectureCode, c.ContentsName
      FROM LiveSession ls
      LEFT JOIN Course c ON ls.course_pk = c.idx
      ORDER BY ls.id
    `);
    
    console.log(`Found ${sessions.length} LiveSession records:\n`);
    
    for (const session of sessions) {
      const hasMapping = session.contents_idx && session.chapter_number;
      const status = hasMapping ? '✅' : '❌';
      
      console.log(`${status} Session #${session.id}: "${session.title}"`);
      console.log(`   Course: ${session.ContentsName} (${session.LectureCode})`);
      console.log(`   contents_idx: ${session.contents_idx || 'NULL'}, chapter_number: ${session.chapter_number || 'NULL'}`);
      
      if (!hasMapping) {
        // Find available LIVE chapters for this course
        const [chapters] = await connection.execute(`
          SELECT c.idx AS contents_idx, c.ChapterNumber, c.ContentsTitle, c.LectureTime
          FROM Contents c
          WHERE c.LectureCode = ? AND c.ContentsType = 'H'
          ORDER BY c.ChapterNumber ASC
        `, [session.LectureCode]);
        
        if (chapters.length > 0) {
          console.log(`   Available LIVE chapters:`);
          for (const ch of chapters) {
            console.log(`     - Chapter ${ch.ChapterNumber}: ${ch.ContentsTitle} (contents_idx=${ch.contents_idx}, ${ch.LectureTime}분)`);
          }
          
          // Suggest SQL to fix
          console.log(`\n   📝 SQL to fix (choose the correct chapter):`);
          for (const ch of chapters) {
            console.log(`   UPDATE LiveSession SET contents_idx = ${ch.contents_idx}, chapter_number = ${ch.ChapterNumber} WHERE id = ${session.id};`);
          }
        } else {
          console.log(`   ⚠️  No LIVE chapters (ContentsType='H') found for this course!`);
        }
      }
      console.log('');
    }
    
    // 2. Summary
    const unmapped = sessions.filter(s => !s.contents_idx || !s.chapter_number);
    console.log('='.repeat(60));
    console.log('SUMMARY');
    console.log('='.repeat(60));
    console.log(`Total LiveSessions: ${sessions.length}`);
    console.log(`Mapped (have contents_idx): ${sessions.length - unmapped.length}`);
    console.log(`Unmapped (need fix): ${unmapped.length}`);
    
    if (unmapped.length > 0) {
      console.log('\n⚠️  Please set the correct contents_idx and chapter_number for unmapped sessions.');
      console.log('   You can use the migrate tool at: /new_ai_logics/live_admin/migrate_session_chapters.php');
      console.log('   Or run the SQL commands shown above.');
    }
    
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  } finally {
    if (connection) {
      await connection.end();
      console.log('\nDisconnected from MySQL');
    }
  }
}

main().catch(console.error);
