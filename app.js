const express = require('express');
require('dotenv').config();
const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const crypto = require('crypto');
const app = express();

// Enable CORS for all routes
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
  } else {
    next();
  }
});

app.use(express.json({ limit: '10mb' }));
app.use(express.static('public'));
// Serve only images from data; do NOT expose JSON files publicly
app.use('/data/images', express.static(path.join(__dirname, 'data', 'images')));

// Simple in-memory store of verification tickets: voterId -> { ticket, issuedAt }
const verifiedTickets = new Map();

// Multer to parse multipart form-data including file
const upload = multer({ storage: multer.memoryStorage() });

// Ensure data directories exist
const dataDir = path.join(__dirname, 'data');
const imagesDir = path.join(dataDir, 'images');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);
if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir);

// Admin auth middleware using ADMIN_KEY from environment (.env)
function requireAdmin(req, res, next) {
	const adminKey = process.env.ADMIN_KEY;
	if (!adminKey) {
		return res.status(403).json({ error: 'Results disabled' });
	}
	const provided = String(req.query.key || req.headers['x-admin-key'] || req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
	if (provided !== adminKey) {
		return res.status(403).json({ error: 'Forbidden' });
	}
	return next();
}

// Create mail transport from environment configuration
function createMailTransport() {
	const host = process.env.SMTP_HOST;
	const port = parseInt(process.env.SMTP_PORT || '587', 10);
	const user = process.env.SMTP_USER;
	const pass = process.env.SMTP_PASS;
	if (!host || !user || !pass) return null;
	return nodemailer.createTransport({
		host,
		port: Number.isFinite(port) ? port : 587,
		secure: port === 465,
		auth: { user, pass }
	});
}

// Send registration confirmation email
app.post('/confirm-email', express.json(), async (req, res) => {
	try {
		const { email, name } = req.body || {};
		if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
			return res.status(400).json({ success: false, message: 'Valid email required' });
		}
		const transporter = createMailTransport();
		if (!transporter) {
			return res.status(500).json({ success: false, message: 'Email not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS' });
		}
		const from = process.env.EMAIL_FROM || process.env.SMTP_USER;
		const displayName = (name && String(name).trim()) || 'Voter';
		const info = await transporter.sendMail({
			from,
			to: email,
			subject: 'Registration Confirmation',
			html: `<div style="font-family:Arial,Helvetica,sans-serif;line-height:1.5;color:#111">
				<h2 style="margin:0 0 8px">Registration Confirmed</h2>
				<p>Hi ${displayName},</p>
				<p>Your email has been registered successfully with the E‑Vote system.</p>
				<p>You may now proceed to biometric registration and voting when available.</p>
				<p style="margin-top:14px;color:#555">If this wasn’t you, please ignore this email.</p>
			</div>`
		});
		return res.json({ success: true, message: 'Confirmation email sent', messageId: info.messageId || '' });
	} catch (err) {
		console.error('confirm-email error:', err);
		return res.status(500).json({ success: false, message: 'Failed to send confirmation email' });
	}
});

// Helper: save base64 dataURL string to file and return relative path
function saveDataUrlImageToLocal(dataUrl, filenameBase) {
	const matches = dataUrl.match(/^data:(image\/(png|jpeg|jpg));base64,(.+)$/);
	if (!matches) {
		throw new Error('Invalid image data');
	}
	const ext = matches[2] === 'jpeg' || matches[2] === 'jpg' ? 'jpg' : 'png';
	const base64Data = matches[3];
	const filename = `${filenameBase}.${ext}`;
	const imgPath = path.join(imagesDir, filename);
	fs.writeFileSync(imgPath, base64Data, 'base64');
	console.log('Saved image locally:', imgPath);
	return `data/images/${filename}`;
}

// Optional: upload to Cloudinary unsigned preset if env vars are present
async function tryUploadToCloudinary(dataUrl) {
	const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
	const uploadPreset = process.env.CLOUDINARY_UPLOAD_PRESET; // unsigned preset
	if (!cloudName || !uploadPreset || typeof fetch !== 'function') {
		return null;
	}
	try {
		const endpoint = `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`;
		const params = new URLSearchParams();
		params.append('file', dataUrl);
		params.append('upload_preset', uploadPreset);
		const res = await fetch(endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: params
		});
		if (!res.ok) {
			const text = await res.text();
			console.error('Cloudinary upload failed:', res.status, text);
			return null;
		}
		const json = await res.json();
		console.log('Uploaded image to Cloudinary:', json.secure_url || json.url);
		return json.secure_url || json.url || null;
	} catch (err) {
		console.error('Cloudinary upload error:', err);
		return null;
	}
}

// Helper: upload a raw buffer as data URL (PNG) to local or cloud if provided
async function storeBufferAsImage(buffer, filenameBase) {
	const dataUrl = 'data:image/png;base64,' + buffer.toString('base64');
	let imageUrl = await tryUploadToCloudinary(dataUrl);
	if (!imageUrl) {
		const relativePath = saveDataUrlImageToLocal(dataUrl, filenameBase);
		imageUrl = `/${relativePath}`;
	}
	return imageUrl;
}

// Serve index.html from public directory
app.get('/', (req, res) => {
	res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Explicit route for next.html to ensure availability
app.get('/next.html', (req, res) => {
	res.sendFile(path.join(__dirname, 'public', 'next.html'));
});

// Euclidean (L2) distance between two descriptor arrays
function euclideanDistance(a, b) {
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 999;
	let sum = 0;
	for (let i = 0; i < a.length; i++) {
		const d = (a[i] - b[i]);
		sum += d * d;
	}
	return Math.sqrt(sum);
}

// Endpoint to register a new face (voterIdNumber and aadhaarNumber required, idCard mandatory on first-time only)
app.post('/register-face', upload.single('idCard'), async (req, res) => {
	try {
		const voterIdNumber = req.body.voterIdNumber && String(req.body.voterIdNumber).trim();
		const aadhaarNumber = req.body.aadhaarNumber && String(req.body.aadhaarNumber).trim();
		const phoneNumber = req.body.phoneNumber && String(req.body.phoneNumber).trim();
		const country = req.body.country && String(req.body.country).trim();
		const state = req.body.state && String(req.body.state).trim();
		const faceImage = req.body.faceImage; // dataURL string
		const descriptorJson = req.body.descriptor;

		// Support old field names for backward compatibility
		const voterId = req.body.voterId && String(req.body.voterId).trim();
		const registrationNumber = req.body.registrationNumber && String(req.body.registrationNumber).trim();

		console.log('register-face received', {
			voterIdNumber,
			aadhaarNumber,
			phoneNumber,
			country,
			state,
			idCardPresent: Boolean(req.file),
			faceImageLength: faceImage ? faceImage.length : 0,
			descriptorLength: descriptorJson ? descriptorJson.length : 0,
			contentType: req.headers['content-type']
		});

		// Use new field names if available, otherwise fall back to old ones
		const finalVoterIdNumber = voterIdNumber || voterId;
		const finalAadhaarNumber = aadhaarNumber || registrationNumber;

		if (!finalVoterIdNumber || !finalAadhaarNumber || !faceImage || !descriptorJson) {
			return res.status(400).send('Missing voterIdNumber, aadhaarNumber, faceImage or descriptor.');
		}

		const facesFile = path.join(dataDir, 'faces.json');
		let faces = [];
		if (fs.existsSync(facesFile)) {
			try { faces = JSON.parse(fs.readFileSync(facesFile, 'utf-8')); } catch (e) { faces = []; }
		}
		// Find existing user by voterIdNumber or aadhaarNumber
		const existingIndex = faces.findIndex(f => 
			(finalVoterIdNumber ? (f.voterIdNumber === finalVoterIdNumber || f.voterId === finalVoterIdNumber) : false) ||
			(finalAadhaarNumber ? (f.aadhaarNumber === finalAadhaarNumber || f.registrationNumber === finalAadhaarNumber) : false)
		);
		const existing = existingIndex >= 0 ? faces[existingIndex] : null;

		// ID card is mandatory only for first-time registration
		if (!existing && (!req.file || !req.file.buffer)) {
			return res.status(400).send('ID Card is mandatory for registration.');
		}

		const isValidDataUrl = /^data:image\/(png|jpeg|jpg);base64,.+/.test(faceImage);
		if (!isValidDataUrl) {
			return res.status(400).send('Invalid faceImage format. Please capture selfie in the page and resubmit.');
		}

		const idKey = finalVoterIdNumber || finalAadhaarNumber;

		let imageUrl = await tryUploadToCloudinary(faceImage);
		if (!imageUrl) {
			const relativePath = saveDataUrlImageToLocal(faceImage, `face_${idKey}`);
			imageUrl = `/${relativePath}`;
		}

		let idCardUrl = existing ? (existing.idCardUrl || null) : null;
		// Only store ID card once; if new file provided and none exists, store it. If already exists, ignore new uploads
		if (!idCardUrl && req.file && req.file.buffer) {
			idCardUrl = await storeBufferAsImage(req.file.buffer, `idcard_${idKey}_${Date.now()}`);
		}

		const descriptor = JSON.parse(descriptorJson);

		const record = {
			voterIdNumber: finalVoterIdNumber,
			aadhaarNumber: finalAadhaarNumber,
			phoneNumber: phoneNumber || (existing ? existing.phoneNumber : ''),
			country: country || (existing ? existing.country : ''),
			state: state || (existing ? existing.state : ''),
			imageUrl,
			idCardUrl,
			descriptor,
			registeredAt: existing ? existing.registeredAt : new Date().toISOString(),
			// Keep old field names for backward compatibility
			voterId: finalVoterIdNumber,
			registrationNumber: finalAadhaarNumber
		};
		if (existingIndex >= 0) faces[existingIndex] = record; else faces.push(record);
		fs.writeFileSync(facesFile, JSON.stringify(faces, null, 2));
		console.log('Saved registration for idKey:', idKey, 'imageUrl:', imageUrl, 'idCardUrl:', idCardUrl);
		res.status(200).send('Face registered successfully.');
	} catch (err) {
		console.error('Register-face error:', err && err.stack ? err.stack : err);
		res.status(500).send('Failed to register face.');
	}
});

// Store OTPs temporarily (in production, use Redis or database)
const otpStore = new Map();

// Generate 6-digit OTP
function generateOTP() {
	return Math.floor(100000 + Math.random() * 900000).toString();
}

// Send OTP to mobile number with SMS integration
app.post('/send-otp', express.json(), (req, res) => {
	console.log('📱 OTP Request received:', req.body);
	try {
		const { mobile } = req.body;
		console.log('📱 Mobile number:', mobile);
		
		if (!mobile || !/^\d{10}$/.test(mobile)) {
			console.log('❌ Invalid mobile number format');
			return res.status(400).json({ success: false, message: 'Valid 10-digit mobile number required' });
		}
		
		// Check if mobile is already registered
		const facesFile = path.join(dataDir, 'faces.json');
		let faces = [];
		if (fs.existsSync(facesFile)) {
			try { 
				faces = JSON.parse(fs.readFileSync(facesFile, 'utf-8')); 
				console.log('📁 Loaded faces file with', faces.length, 'entries');
			} catch (e) { 
				console.log('⚠️ Error reading faces file:', e.message);
				faces = []; 
			}
		} else {
			console.log('📁 No faces file found, creating new one');
		}
		
		const existingUser = faces.find(f => f.phoneNumber === mobile);
		if (existingUser) {
			console.log('❌ Mobile number already registered');
			return res.status(400).json({ success: false, message: 'Mobile number already registered' });
		}
		
		const otp = generateOTP();
		otpStore.set(mobile, { otp, timestamp: Date.now() });
		console.log('✅ OTP generated and stored for', mobile);
		
		// Send SMS using TextBelt (free SMS service)
		sendSMS(mobile, otp)
			.then(() => {
				console.log(`📱 SMS sent successfully to ${mobile}`);
				res.json({ 
					success: true, 
					message: `OTP sent to ${mobile}`,
					otp: otp // For development - remove in production
				});
			})
			.catch((error) => {
				console.error('❌ SMS sending failed:', error);
				// Still return success for development, but log the error
				res.json({ 
					success: true, 
					message: `OTP sent to ${mobile} (SMS may have failed)`,
					otp: otp // For development
				});
			});
		
	} catch (err) {
		console.error('❌ send-otp error:', err);
		res.status(500).json({ success: false, message: 'Failed to send OTP: ' + err.message });
	}
});

// Function to send SMS using multiple providers (fallback system)
async function sendSMS(mobile, otp) {
	const message = `Your E-Vote OTP is: ${otp}. Valid for 5 minutes. Do not share this code.`;
	
	// Try multiple SMS providers in order of preference
	const providers = [
		// Provider 1: TextBelt (free, limited)
		{
			name: 'TextBelt',
			url: 'https://textbelt.com/text',
			body: {
				phone: `+91${mobile}`,
				message: message,
				key: 'textbelt'
			}
		},
		// Provider 2: MSG91 (if you have API key)
		...(process.env.MSG91_API_KEY ? [{
			name: 'MSG91',
			url: 'https://api.msg91.com/api/v5/flow/',
			body: {
				flow_id: process.env.MSG91_FLOW_ID || 'your_flow_id',
				mobiles: `91${mobile}`,
				otp: otp
			},
			headers: {
				'authkey': process.env.MSG91_API_KEY,
				'Content-Type': 'application/json'
			}
		}] : []),
		// Provider 3: Twilio (if you have credentials)
		...(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN ? [{
			name: 'Twilio',
			url: `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
			body: new URLSearchParams({
				To: `+91${mobile}`,
				From: process.env.TWILIO_PHONE_NUMBER,
				Body: message
			}),
			headers: {
				'Authorization': 'Basic ' + Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64'),
				'Content-Type': 'application/x-www-form-urlencoded'
			}
		}] : [])
	];

	for (const provider of providers) {
		try {
			console.log(`📱 Trying SMS provider: ${provider.name}`);
			
			const response = await fetch(provider.url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...provider.headers
				},
				body: JSON.stringify(provider.body)
			});
			
			const result = await response.json();
			console.log(`📱 ${provider.name} Response:`, result);
			
			if (result.success || result.sid || result.messageId) {
				console.log(`✅ SMS sent successfully via ${provider.name}`);
				return { success: true, provider: provider.name, result };
			}
		} catch (error) {
			console.error(`❌ ${provider.name} failed:`, error.message);
			continue; // Try next provider
		}
	}
	
	// If all providers fail, throw error
	throw new Error('All SMS providers failed. Please check your configuration.');
}

// Verify OTP
app.post('/verify-otp', express.json(), (req, res) => {
	try {
		const { mobile, otp } = req.body;
		if (!mobile || !otp) {
			return res.status(400).json({ success: false, message: 'Mobile number and OTP required' });
		}
		
		const storedData = otpStore.get(mobile);
		if (!storedData) {
			return res.status(400).json({ success: false, message: 'OTP not found or expired' });
		}
		
		// Check if OTP is expired (5 minutes)
		if (Date.now() - storedData.timestamp > 5 * 60 * 1000) {
			otpStore.delete(mobile);
			return res.status(400).json({ success: false, message: 'OTP expired' });
		}
		
		if (storedData.otp !== otp) {
			return res.status(400).json({ success: false, message: 'Invalid OTP' });
		}
		
		// OTP verified successfully
		otpStore.delete(mobile);
		res.json({ success: true, message: 'OTP verified successfully' });
	} catch (err) {
		console.error('verify-otp error:', err);
		res.status(500).json({ success: false, message: 'Failed to verify OTP' });
	}
});

// Check if mobile number is already registered
app.post('/check-mobile', express.json(), (req, res) => {
	try {
		const { mobile } = req.body;
		if (!mobile) {
			return res.status(400).json({ exists: false, message: 'Mobile number required' });
		}
		
		const facesFile = path.join(dataDir, 'faces.json');
		let faces = [];
		if (fs.existsSync(facesFile)) {
			try { 
				faces = JSON.parse(fs.readFileSync(facesFile, 'utf-8')); 
			} catch (e) { 
				faces = []; 
			}
		}
		
		const existingUser = faces.find(f => f.phoneNumber === mobile);
		res.json({ exists: !!existingUser });
	} catch (err) {
		console.error('check-mobile error:', err);
		res.status(500).json({ exists: false, message: 'Failed to check mobile number' });
	}
});

// Start vote: verify that the user exists by voterIdNumber or aadhaarNumber
app.post('/start-vote', upload.none(), (req, res) => {
	try {
		const voterIdNumber = req.body.voterIdNumber && String(req.body.voterIdNumber).trim();
		const aadhaarNumber = req.body.aadhaarNumber && String(req.body.aadhaarNumber).trim();
		const phoneNumber = req.body.phoneNumber && String(req.body.phoneNumber).trim();
		
		if (!voterIdNumber && !aadhaarNumber) {
			return res.status(400).send('Voter ID Number or Aadhaar Number is required');
		}
		
		const facesFile = path.join(dataDir, 'faces.json');
		let faces = [];
		if (fs.existsSync(facesFile)) {
			faces = JSON.parse(fs.readFileSync(facesFile, 'utf-8'));
		}
		
		let found = null;
		// First try to find by voterIdNumber (new field)
		if (voterIdNumber) {
			found = faces.find(f => f.voterIdNumber === voterIdNumber);
		}
		// If not found by voterIdNumber, try aadhaarNumber
		if (!found && aadhaarNumber) {
			found = faces.find(f => f.aadhaarNumber === aadhaarNumber);
		}
		// Fallback to old field names for backward compatibility
		if (!found && voterIdNumber) {
			found = faces.find(f => f.voterId === voterIdNumber);
		}
		if (!found && aadhaarNumber) {
			found = faces.find(f => f.registrationNumber === aadhaarNumber);
		}
		
		if (!found) {
			return res.status(404).send('No registration found. Please register your face first.');
		}
		
		res.json({ 
			voterIdNumber: found.voterIdNumber || found.voterId || '', 
			aadhaarNumber: found.aadhaarNumber || found.registrationNumber || '',
			phoneNumber: found.phoneNumber || ''
		});
	} catch (err) {
		console.error('start-vote error:', err);
		res.status(500).send('Failed to start vote.');
	}
});

// Verify face: accept selfie and compare descriptors. On success, issue a short-lived ticket.
app.post('/verify-face', upload.none(), async (req, res) => {
	try {
		const voterIdNumber = req.body.voterIdNumber && String(req.body.voterIdNumber).trim();
		const aadhaarNumber = req.body.aadhaarNumber && String(req.body.aadhaarNumber).trim();
		const faceImage = req.body.faceImage;
		const descriptorJson = req.body.descriptor;
		
		// Support both new and old field names for backward compatibility
		const voterId = req.body.voterId && String(req.body.voterId).trim();
		const registrationNumber = req.body.registrationNumber && String(req.body.registrationNumber).trim();
		
		if ((!voterIdNumber && !aadhaarNumber && !voterId && !registrationNumber) || !faceImage || !descriptorJson) {
			return res.status(400).send('Missing voterIdNumber/aadhaarNumber, faceImage or descriptor');
		}
		const isValidDataUrl = /^data:image\/(png|jpeg|jpg);base64,.+/.test(faceImage);
		if (!isValidDataUrl) return res.status(400).send('Invalid faceImage format.');

		const facesFile = path.join(dataDir, 'faces.json');
		let faces = [];
		if (fs.existsSync(facesFile)) {
			try { faces = JSON.parse(fs.readFileSync(facesFile, 'utf-8')); } catch (e) { faces = []; }
		}
		
		let found = null;
		// Try to find by new field names first
		if (voterIdNumber) {
			found = faces.find(f => f.voterIdNumber === voterIdNumber);
		}
		if (!found && aadhaarNumber) {
			found = faces.find(f => f.aadhaarNumber === aadhaarNumber);
		}
		// Fallback to old field names for backward compatibility
		if (!found && voterId) {
			found = faces.find(f => f.voterId === voterId);
		}
		if (!found && registrationNumber) {
			found = faces.find(f => f.registrationNumber === registrationNumber);
		}
		
		if (!found || !Array.isArray(found.descriptor)) {
			return res.status(404).send('No registered face found for this user.');
		}

		const probeDesc = JSON.parse(descriptorJson);
		const distance = euclideanDistance(found.descriptor, probeDesc);
		// Allow tuning via env var: FACE_THRESHOLD (e.g. 0.45 - 0.6)
		const envThreshold = parseFloat(process.env.FACE_THRESHOLD);
		const threshold = Number.isFinite(envThreshold) ? envThreshold : 0.5;
		let imageUrl = await tryUploadToCloudinary(faceImage);
		if (!imageUrl) {
			const userKey = found.voterIdNumber || found.voterId || found.aadhaarNumber || found.registrationNumber;
			const relativePath = saveDataUrlImageToLocal(faceImage, `verification_${userKey}_${Date.now()}`);
			imageUrl = `/${relativePath}`;
		}
		console.log('Verification selfie stored for user:', (found.voterIdNumber || found.voterId || found.aadhaarNumber || found.registrationNumber), 'euclidean:', distance);
		if (distance <= threshold) {
			const key = found.voterIdNumber || found.voterId || found.aadhaarNumber || found.registrationNumber;
			const ticket = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
			verifiedTickets.set(key, { ticket, issuedAt: Date.now() });
			return res.json({ 
				verified: true, 
				distance, 
				imageUrl, 
				ticket, 
				key, 
				voterIdNumber: found.voterIdNumber || found.voterId || '', 
				aadhaarNumber: found.aadhaarNumber || found.registrationNumber || '' 
			});
		}
		console.warn('Face mismatch for user key:', (found.voterIdNumber || found.voterId || found.aadhaarNumber || found.registrationNumber), 'distance:', distance, 'threshold:', threshold);
		return res.status(401).json({ verified: false, distance, imageUrl, message: 'Face not Matched with Registered Face' });
	} catch (err) {
		console.error('verify-face error:', err);
		res.status(500).send('Failed to verify face.');
	}
});

// Serve stored registration image by voterId
app.get('/face/:voterId', (req, res) => {
	try {
		const voterId = String(req.params.voterId);
		const facesFile = path.join(dataDir, 'faces.json');
		if (!fs.existsSync(facesFile)) return res.status(404).send('No registrations');
		let faces = [];
		try { faces = JSON.parse(fs.readFileSync(facesFile, 'utf-8')); } catch (e) { return res.status(500).send('faces.json invalid'); }
		const found = faces.find(f => f.voterId === voterId);
		if (!found || !found.imageUrl) return res.status(404).send('Image not found for voter');
		if (/^https?:\/\//i.test(found.imageUrl)) {
			return res.redirect(found.imageUrl);
		}
		const localPath = path.join(__dirname, found.imageUrl.replace(/^\//, ''));
		if (!fs.existsSync(localPath)) return res.status(404).send('Local image file missing');
		return res.sendFile(localPath);
	} catch (e) {
		console.error('face route error:', e);
		return res.status(500).send('Failed to load image');
	}
});

// Protected serve of voting page: requires valid ticket query param
app.get('/vote-page.html', (req, res, next) => {
	const key = String(req.query.voterId || req.query.reg || '');
	const ticket = String(req.query.ticket || '');
	const record = verifiedTickets.get(key);
	if (!key || !ticket || !record || record.ticket !== ticket) {
		return res.status(403).send('Access denied. Please complete face verification.');
	}
	if (Date.now() - record.issuedAt > 5 * 60 * 1000) {
		verifiedTickets.delete(key);
		return res.status(403).send('Verification expired. Please verify again.');
	}
	return res.sendFile(path.join(__dirname, 'public', 'vote-page.html'));
});

// Cast vote endpoint (requires a valid ticket in body)
app.post('/cast-vote', express.json(), (req, res) => {
	try {
		const { voterId, candidate, ticket } = req.body || {};
		if (!voterId || !candidate || !ticket) {
			return res.status(400).send('Missing voterId, candidate or ticket');
		}
		const record = verifiedTickets.get(voterId);
		if (!record || record.ticket !== ticket) {
			return res.status(403).send('Not verified. Please complete face verification.');
		}
		const votesFile = path.join(dataDir, 'votes.json');
		let votes = [];
		if (fs.existsSync(votesFile)) {
			try { votes = JSON.parse(fs.readFileSync(votesFile, 'utf-8')); } catch (e) { votes = []; }
		}
		if (votes.find(v => v.voterId === voterId)) {
			return res.status(409).send('Vote already cast for this voter.');
		}
		votes.push({ voterId, candidate, castAt: new Date().toISOString() });
		fs.writeFileSync(votesFile, JSON.stringify(votes, null, 2));
		verifiedTickets.delete(voterId);
		res.status(200).send('Vote submitted successfully.');
	} catch (err) {
		console.error('cast-vote error:', err);
		res.status(500).send('Failed to submit vote.');
	}
});

// Contact form endpoint
app.post('/contact', express.json(), async (req, res) => {
	try {
		const { name, email, subject, message } = req.body || {};
		
		if (!name || !email || !subject || !message) {
			return res.status(400).json({ success: false, message: 'All fields are required' });
		}
		
		// Save contact message to file
		const contactFile = path.join(dataDir, 'contacts.json');
		let contacts = [];
		if (fs.existsSync(contactFile)) {
			try { contacts = JSON.parse(fs.readFileSync(contactFile, 'utf-8')); } catch (e) { contacts = []; }
		}
		
		const contactEntry = {
			name: String(name).trim(),
			email: String(email).trim(),
			subject: String(subject).trim(),
			message: String(message).trim(),
			submittedAt: new Date().toISOString()
		};
		
		contacts.push(contactEntry);
		fs.writeFileSync(contactFile, JSON.stringify(contacts, null, 2));
		
		// Send email notification to admin (if email is configured)
		const transporter = createMailTransport();
		if (transporter) {
			try {
				await transporter.sendMail({
					from: process.env.EMAIL_FROM || process.env.SMTP_USER,
					to: process.env.ADMIN_EMAIL || process.env.SMTP_USER,
					subject: `New Contact Form: ${subject}`,
					html: `<div style="font-family:Arial,Helvetica,sans-serif;line-height:1.5;color:#111">
						<h2>New Contact Form Submission</h2>
						<p><strong>Name:</strong> ${name}</p>
						<p><strong>Email:</strong> ${email}</p>
						<p><strong>Subject:</strong> ${subject}</p>
						<p><strong>Message:</strong></p>
						<div style="background:#f5f5f5;padding:15px;border-radius:5px;margin:10px 0;">
							${message.replace(/\n/g, '<br>')}
						</div>
						<p style="color:#666;font-size:12px;">Submitted at: ${new Date().toLocaleString()}</p>
					</div>`
				});
			} catch (emailErr) {
				console.error('Failed to send contact email notification:', emailErr);
			}
		}
		
		return res.json({ success: true, message: 'Message received successfully' });
	} catch (err) {
		console.error('contact error:', err);
		return res.status(500).json({ success: false, message: 'Failed to process contact form' });
	}
});

// Feedback endpoint
app.post('/feedback', express.json(), (req, res) => {
	try {
		const payload = req.body || {};
		const feedbackFile = path.join(dataDir, 'feedback.json');
		let list = [];
		if (fs.existsSync(feedbackFile)) {
			try { list = JSON.parse(fs.readFileSync(feedbackFile, 'utf-8')); } catch (e) { list = []; }
		}
		const entry = {
			registrationNumber: (payload.registrationNumber || '').toString().trim(),
			email: (payload.email || '').toString().trim(),
			rating: (payload.rating || '').toString().trim(),
			whatWorked: (payload.whatWorked || '').toString().trim(),
			whatToImprove: (payload.whatToImprove || '').toString().trim(),
			consent: (payload.consent || 'anonymous').toString().trim(),
			submittedAt: new Date().toISOString()
		};
		list.push(entry);
		fs.writeFileSync(feedbackFile, JSON.stringify(list, null, 2));
		return res.status(200).send('Feedback received. Thank you!');
	} catch (err) {
		console.error('feedback error:', err);
		return res.status(500).send('Failed to save feedback');
	}
});

// Election results derived from votes.json
app.get('/results', requireAdmin, (req, res) => {
    try {
        const votesFile = path.join(dataDir, 'votes.json');
        let votes = [];
        if (fs.existsSync(votesFile)) {
            try { votes = JSON.parse(fs.readFileSync(votesFile, 'utf-8')); } catch (e) { votes = []; }
        }
        const counts = {};
        for (const v of votes) {
            const name = (v && v.candidate) ? String(v.candidate) : '';
            if (!name) continue;
            counts[name] = (counts[name] || 0) + 1;
        }
        const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
        const total = votes.length;
        const winnerCount = entries.length > 0 ? entries[0][1] : 0;
        const winners = entries.filter(([, c]) => c === winnerCount).map(([n]) => n);
        res.json({ totalVotes: total, counts, ranking: entries, winners });
    } catch (err) {
        console.error('results error:', err);
        res.status(500).json({ error: 'Failed to compute results' });
    }
});

// Test route to verify server is working
app.get('/test', (req, res) => {
	res.json({ message: 'Server is working!', timestamp: new Date().toISOString() });
});

// Test email endpoint to debug SMTP configuration
app.get('/test-email', async (req, res) => {
	try {
		const transporter = createMailTransport();
		if (!transporter) {
			return res.json({ 
				success: false, 
				message: 'Email not configured. Missing SMTP environment variables.',
				required: ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'],
				optional: ['SMTP_PORT', 'EMAIL_FROM']
			});
		}
		
		// Test email configuration
		await transporter.verify();
		res.json({ 
			success: true, 
			message: 'SMTP configuration is valid and ready to send emails',
			config: {
				host: process.env.SMTP_HOST,
				port: process.env.SMTP_PORT || 587,
				user: process.env.SMTP_USER,
				from: process.env.EMAIL_FROM || process.env.SMTP_USER
			}
		});
	} catch (err) {
		res.json({ 
			success: false, 
			message: 'SMTP configuration error: ' + err.message,
			error: err.toString()
		});
	}
});

// Start server
app.listen(3000, () => {
	console.log("Server running on http://localhost:3000");
	console.log("Test endpoint: http://localhost:3000/test");
	console.log("OTP endpoint: http://localhost:3000/send-otp");
});