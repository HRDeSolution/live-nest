/**
 * Fix totalDurationSec for all participants
 * 
 * This script recalculates totalDurationSec based on:
 * 1. Sum of all session durationSec values
 * 2. Calculate missing durationSec from joinedAt/leftAt timestamps
 * 3. Use timeline fallback (createdAt to lastSeenAt) for sessions without leftAt
 * 
 * Usage:
 *   node fix-totalDurationSec.js                    # Dry run (default)
 *   node fix-totalDurationSec.js --execute          # Actually update the database
 *   node fix-totalDurationSec.js --meeting=<id>     # Filter by meeting ID
 *   node fix-totalDurationSec.js --participant=<id> # Filter by participant ID
 */

const { MongoClient, ObjectId } = require('mongodb');
const dotenv = require('dotenv');
const path = require('path');

// Load environment variables
dotenv.config({ path: path.join(__dirname, '.env') });

const MONGODB_URI = process.env.MONGODB_CONNECTION_STRING || process.env.MONGODB_URI || 'mongodb://localhost:27017';
const DB_NAME = process.env.MONGO_DATABASE || process.env.MONGODB_DATABASE || 'hrdoedu_com';

// Parse command line arguments
const args = process.argv.slice(2);
const dryRun = !args.includes('--execute');
const meetingIdArg = args.find(a => a.startsWith('--meeting='));
const participantIdArg = args.find(a => a.startsWith('--participant='));
const meetingId = meetingIdArg ? meetingIdArg.split('=')[1] : null;
const participantId = participantIdArg ? participantIdArg.split('=')[1] : null;

async function main() {
  console.log('='.repeat(60));
  console.log('Fix totalDurationSec Script');
  console.log('='.repeat(60));
  console.log(`Mode: ${dryRun ? 'DRY RUN (no changes will be made)' : 'EXECUTE (will update database)'}`);
  console.log(`Database: ${DB_NAME}`);
  if (meetingId) console.log(`Filter by meetingId: ${meetingId}`);
  if (participantId) console.log(`Filter by participantId: ${participantId}`);
  console.log('='.repeat(60));
  console.log('');

  let client;
  
  try {
    client = new MongoClient(MONGODB_URI);
    await client.connect();
    console.log('Connected to MongoDB');
    
    const db = client.db(DB_NAME);
    const participantsCollection = db.collection('participants');
    
    // Build filter
    const filter = {};
    if (participantId) {
      filter._id = new ObjectId(participantId);
    } else if (meetingId) {
      filter.meetingId = new ObjectId(meetingId);
    }
    
    // Find participants
    const participants = await participantsCollection.find(filter).toArray();
    console.log(`Found ${participants.length} participants to process\n`);
    
    let processed = 0;
    let updated = 0;
    let skipped = 0;
    let errors = [];
    
    for (const participant of participants) {
      processed++;
      
      const sessions = participant.sessions || [];
      const currentTotal = participant.totalDurationSec || 0;
      
      // Calculate total from sessions
      let calculatedFromSessions = 0;
      
      for (let i = 0; i < sessions.length; i++) {
        const session = sessions[i];
        if (!session || !session.joinedAt) continue;
        
        const joinedAt = new Date(session.joinedAt).getTime();
        const leftAt = session.leftAt ? new Date(session.leftAt).getTime() : null;
        const existingDuration = session.durationSec;
        
        let sessionDuration = 0;
        
        if (existingDuration !== undefined && existingDuration !== null && existingDuration > 0 && leftAt) {
          // Use existing duration if valid and session is closed
          sessionDuration = existingDuration;
        } else if (joinedAt && leftAt && leftAt > joinedAt) {
          // Calculate from timestamps
          sessionDuration = Math.floor((leftAt - joinedAt) / 1000);
        } else if (joinedAt && !leftAt) {
          // Session not closed - use next session's joinedAt or lastSeenAt
          if (i < sessions.length - 1 && sessions[i + 1]?.joinedAt) {
            const nextJoinedAt = new Date(sessions[i + 1].joinedAt).getTime();
            if (nextJoinedAt > joinedAt) {
              sessionDuration = Math.floor((nextJoinedAt - joinedAt) / 1000);
            }
          } else if (participant.lastSeenAt) {
            // Last session - use lastSeenAt
            const lastSeenAt = new Date(participant.lastSeenAt).getTime();
            if (lastSeenAt > joinedAt) {
              sessionDuration = Math.floor((lastSeenAt - joinedAt) / 1000);
            }
          }
        }
        
        calculatedFromSessions += Math.max(0, sessionDuration);
      }
      
      // Timeline fallback: createdAt to lastSeenAt
      let timelineDuration = 0;
      if (participant.createdAt && participant.lastSeenAt) {
        const createdAt = new Date(participant.createdAt).getTime();
        const lastSeenAt = new Date(participant.lastSeenAt).getTime();
        if (lastSeenAt > createdAt) {
          timelineDuration = Math.floor((lastSeenAt - createdAt) / 1000);
        }
      }
      
      // Use the maximum of calculated values
      let newTotal = Math.max(calculatedFromSessions, timelineDuration);
      
      // Cap at reasonable max (24 hours = 86400 seconds)
      newTotal = Math.min(newTotal, 86400);
      
      const needsUpdate = newTotal > currentTotal;
      const difference = newTotal - currentTotal;
      
      if (needsUpdate) {
        console.log(`\n[${processed}] Participant: ${participant.displayName || 'Unknown'}`);
        console.log(`    ID: ${participant._id}`);
        console.log(`    Sessions: ${sessions.length}`);
        console.log(`    Current totalDurationSec: ${currentTotal} (${formatDuration(currentTotal)})`);
        console.log(`    Calculated from sessions: ${calculatedFromSessions} (${formatDuration(calculatedFromSessions)})`);
        console.log(`    Timeline duration: ${timelineDuration} (${formatDuration(timelineDuration)})`);
        console.log(`    New totalDurationSec: ${newTotal} (${formatDuration(newTotal)})`);
        console.log(`    Difference: +${difference} seconds (+${formatDuration(difference)})`);
        
        if (!dryRun) {
          try {
            const result = await participantsCollection.updateOne(
              { _id: participant._id },
              { $set: { totalDurationSec: newTotal } }
            );
            
            if (result.modifiedCount > 0) {
              console.log(`    ✅ UPDATED successfully`);
              updated++;
            } else {
              console.log(`    ⚠️ No modification (already up to date?)`);
              skipped++;
            }
          } catch (err) {
            console.log(`    ❌ ERROR: ${err.message}`);
            errors.push({ participantId: participant._id.toString(), error: err.message });
          }
        } else {
          console.log(`    📝 Would update (dry run)`);
          updated++;
        }
      } else {
        skipped++;
      }
    }
    
    // Summary
    console.log('\n' + '='.repeat(60));
    console.log('SUMMARY');
    console.log('='.repeat(60));
    console.log(`Total processed: ${processed}`);
    console.log(`${dryRun ? 'Would update' : 'Updated'}: ${updated}`);
    console.log(`Skipped (no change needed): ${skipped}`);
    console.log(`Errors: ${errors.length}`);
    
    if (errors.length > 0) {
      console.log('\nErrors:');
      errors.forEach(e => console.log(`  - ${e.participantId}: ${e.error}`));
    }
    
    if (dryRun && updated > 0) {
      console.log('\n⚠️  This was a DRY RUN. No changes were made.');
      console.log('    Run with --execute to apply the changes.');
    }
    
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  } finally {
    if (client) {
      await client.close();
      console.log('\nDisconnected from MongoDB');
    }
  }
}

function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return '0s';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  
  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (secs > 0 || parts.length === 0) parts.push(`${secs}s`);
  
  return parts.join(' ');
}

main().catch(console.error);
