const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ZIP_NAME = 'sandwich.zip';
const FILES_TO_PACKAGE = [
  'manifest.json',
  'popup.html',
  'popup.js',
  'popup.css',
  'content.js',
  'content.css',
  'background.js'
];

console.log('🥪 Sandwich Chrome Extension Packager 🥪');
console.log('-----------------------------------------');

// Verify files exist
const missingFiles = FILES_TO_PACKAGE.filter(f => !fs.existsSync(path.join(__dirname, f)));
if (missingFiles.length > 0) {
  console.error(`❌ Error: Missing files required for packaging: ${missingFiles.join(', ')}`);
  process.exit(1);
}

// Clean up existing zip
if (fs.existsSync(path.join(__dirname, ZIP_NAME))) {
  try {
    fs.unlinkSync(path.join(__dirname, ZIP_NAME));
    console.log(`🧹 Removed existing ${ZIP_NAME}`);
  } catch (err) {
    console.warn(`⚠️ Warning: Could not delete existing zip: ${err.message}`);
  }
}

// Method 1: Try using 'archiver' npm package if installed
try {
  const archiver = require('archiver');
  console.log('📦 Using "archiver" library to package...');
  
  const output = fs.createWriteStream(path.join(__dirname, ZIP_NAME));
  const archive = archiver('zip', { zlib: { level: 9 } });

  output.on('close', () => {
    console.log(`\n✅ Success! extension packaged into: ${path.resolve(ZIP_NAME)}`);
    console.log(`📏 File size: ${(archive.pointer() / 1024).toFixed(2)} KB`);
  });

  archive.on('error', (err) => {
    throw err;
  });

  archive.pipe(output);

  FILES_TO_PACKAGE.forEach(file => {
    archive.file(file, { name: file });
  });

  archive.finalize();

} catch (err) {
  // Method 2: Fallback to system-specific zip tools (PowerShell Compress-Archive on Windows)
  console.log('⚠️ "archiver" npm package not found or failed. Attempting system zip fallback...');
  
  if (process.platform === 'win32') {
    try {
      console.log('🖥️ Windows detected. Running PowerShell Compress-Archive...');
      
      // PowerShell expects comma-separated file list wrapped in quotes, or paths
      const fileListStr = FILES_TO_PACKAGE.map(f => `"${f}"`).join(', ');
      const psCommand = `powershell -NoProfile -Command "Compress-Archive -Path ${fileListStr} -DestinationPath '${ZIP_NAME}' -Force"`;
      
      execSync(psCommand, { stdio: 'inherit' });
      
      if (fs.existsSync(path.join(__dirname, ZIP_NAME))) {
        const stats = fs.statSync(path.join(__dirname, ZIP_NAME));
        console.log(`\n✅ Success! extension packaged into: ${path.resolve(ZIP_NAME)}`);
        console.log(`📏 File size: ${(stats.size / 1024).toFixed(2)} KB`);
      } else {
        throw new Error('PowerShell command finished but zip file was not found.');
      }
    } catch (winErr) {
      console.error(`❌ Windows fallback packaging failed: ${winErr.message}`);
      console.log('\n💡 Tip: Please run "npm install" first to install the archiver package, then run "npm run build".');
      process.exit(1);
    }
  } else {
    // macOS/Linux zip fallback
    try {
      console.log('🖥️ Unix detected. Running standard zip command...');
      const filesStr = FILES_TO_PACKAGE.join(' ');
      execSync(`zip -9 ${ZIP_NAME} ${filesStr}`, { stdio: 'inherit' });
      console.log(`\n✅ Success! extension packaged into: ${path.resolve(ZIP_NAME)}`);
    } catch (unixErr) {
      console.error(`❌ Unix zip command failed: ${unixErr.message}`);
      console.log('\n💡 Tip: Please run "npm install" first to install the archiver package, then run "npm run build".');
      process.exit(1);
    }
  }
}
