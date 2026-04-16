/**
 * Trigger re-sync for LiveSession to write correct Progress entries
 */

const http = require('http');
const https = require('https');

// API endpoint - adjust host/port as needed
const HOST = '127.0.0.1';
const PORT = 80;
const PATH = '/new_ai_logics_uniAI/live_admin/api_sync_logs.php?action=sync_session&session_id=1';

console.log('Triggering sync for session_id=1...');
console.log(`URL: http://${HOST}:${PORT}${PATH}`);

const options = {
  hostname: HOST,
  port: PORT,
  path: PATH,
  method: 'GET',
  headers: {
    'Content-Type': 'application/json',
  },
};

const req = http.request(options, (res) => {
  let data = '';
  
  res.on('data', (chunk) => {
    data += chunk;
  });
  
  res.on('end', () => {
    console.log('\nResponse status:', res.statusCode);
    try {
      const json = JSON.parse(data);
      console.log('Response:', JSON.stringify(json, null, 2));
    } catch (e) {
      console.log('Response (raw):', data.substring(0, 2000));
    }
  });
});

req.on('error', (error) => {
  console.error('Error:', error.message);
  console.log('\nNote: You may need to call the sync API from a browser or via curl:');
  console.log(`curl "http://yourserver/new_ai_logics_uniAI/live_admin/api_sync_logs.php?action=sync_session&session_id=1"`);
});

req.end();
