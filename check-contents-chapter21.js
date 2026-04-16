/**
 * Check Contents table for chapter 21 of D0403
 */

const mysql = require('mysql2/promise');

const DB_CONFIG = {
  host: '192.168.11.75',
  user: 'root',
  password: 'hrdlms1234!@#$',
  database: 'hrd',
  port: 3306,
};

async function main() {
  let connection;
  
  try {
    connection = await mysql.createConnection(DB_CONFIG);
    console.log('Connected to MySQL\n');
    
    // 1. Get course info for D0403
    const [courses] = await connection.execute(`
      SELECT idx, LectureCode, ContentsName, Chapter 
      FROM Course 
      WHERE LectureCode = 'D0403' AND Del = 'N'
    `);
    
    console.log('Course D0403:');
    console.log(courses[0]);
    console.log('');
    
    // 2. Get all LIVE chapters (ContentsType='H') for D0403
    const [liveChapters] = await connection.execute(`
      SELECT c.idx AS contents_idx, c.OrderByNum AS ChapterNumber, c.ContentsTitle, c.ContentsType, c.LectureTime,
             cd.Seq AS ContentsDetail_Seq, ch.Seq AS Chapter_Seq
      FROM Contents c
      LEFT JOIN ContentsDetail cd ON c.idx = cd.Contents_idx
      LEFT JOIN Chapter ch ON ch.Sub_idx = c.idx AND ch.LectureCode = c.LectureCode AND ch.ChapterType = 'A'
      WHERE c.LectureCode = 'D0403' AND c.ContentsType = 'H'
      ORDER BY c.OrderByNum ASC
    `);
    
    console.log('LIVE chapters (ContentsType=H) for D0403:');
    console.log('='.repeat(100));
    for (const ch of liveChapters) {
      console.log(`Chapter ${ch.ChapterNumber}: "${ch.ContentsTitle}"`);
      console.log(`  contents_idx: ${ch.contents_idx}, ContentsDetail_Seq: ${ch.ContentsDetail_Seq}, Chapter_Seq: ${ch.Chapter_Seq}`);
      console.log(`  LectureTime: ${ch.LectureTime}분, ContentsType: ${ch.ContentsType}`);
      console.log('');
    }
    
    // 3. Check if contents_idx=12345 exists
    const [check12345] = await connection.execute(`
      SELECT c.idx, c.OrderByNum AS ChapterNumber, c.ContentsTitle, c.LectureCode, c.ContentsType
      FROM Contents c
      WHERE c.idx = 12345
    `);
    
    console.log('='.repeat(60));
    console.log('Checking if contents_idx=12345 exists:');
    if (check12345.length > 0) {
      console.log(check12345[0]);
    } else {
      console.log('❌ contents_idx=12345 DOES NOT EXIST! This is the problem.');
    }
    
    // 4. Check current LiveSession mapping
    const [liveSessions] = await connection.execute(`
      SELECT ls.*, c.LectureCode, c.ContentsName
      FROM LiveSession ls
      LEFT JOIN Course c ON ls.course_pk = c.idx
      ORDER BY ls.id
    `);
    
    console.log('\n' + '='.repeat(60));
    console.log('Current LiveSession mappings:');
    for (const ls of liveSessions) {
      console.log(`Session #${ls.id}: course_pk=${ls.course_pk}, contents_idx=${ls.contents_idx}, chapter_number=${ls.chapter_number}`);
      console.log(`  Course: ${ls.ContentsName} (${ls.LectureCode})`);
    }
    
    // 5. Suggest the correct fix
    if (liveChapters.length > 0) {
      console.log('\n' + '='.repeat(60));
      console.log('SUGGESTED FIX:');
      console.log('Run one of these SQL commands to fix the LiveSession mapping:\n');
      
      for (const ch of liveChapters) {
        if (ch.ChapterNumber === 21) {
          console.log(`-- For Chapter 21:`);
          console.log(`UPDATE LiveSession SET contents_idx = ${ch.contents_idx}, chapter_number = ${ch.ChapterNumber} WHERE id = 1;`);
        }
      }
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
