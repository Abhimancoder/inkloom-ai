#!/usr/bin/env node
/**
 * Protected Administrative User Provisioning CLI.
 * Creates or updates an authenticated Inkloom AI user without any public signup route
 * and without hardcoding passwords or default administrator credentials.
 *
 * Usage:
 *   node scripts/provisionUser.js --email user@company.com --name "Jane Doe" --role "Brand Manager" --all-brands
 *   node scripts/provisionUser.js --email author@company.com --name "John" --role "Content Author" --brands "<id1>,<id2>"
 *
 * Password is read securely from PROVISION_USER_PASSWORD env var or interactive stdin prompt.
 */

import dotenv from 'dotenv'
import mongoose from 'mongoose'
import readline from 'readline'
import path from 'path'
import { fileURLToPath } from 'url'
import { connectDB } from '../config/db.js'
import { User } from '../models/User.js'
import { BrandProfile } from '../models/BrandProfile.js'
import { ALL_ROLES } from '../constants/roles.js'
import { hashPassword } from '../utils/password.js'

const __filename = fileURLToPath(import.meta.url)

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--all-brands') {
      args.allBrands = true
    } else if (token.startsWith('--')) {
      const key = token.slice(2)
      const val = argv[i + 1]
      if (val && !val.startsWith('--')) {
        args[key] = val
        i++
      }
    }
  }
  return args
}

function promptPassword(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, (answer) => {
      rl.close()
      resolve(answer)
    })
  })
}

export async function provisionAccount({ email, name, role, password, brandIds = [] }, { UserModel = User } = {}) {
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Valid --email is required.')
  }
  if (!name || name.trim().length < 2) {
    throw new Error('Valid --name (>= 2 chars) is required.')
  }
  if (!ALL_ROLES.includes(role)) {
    throw new Error(`Invalid --role. Allowed roles: ${ALL_ROLES.join(', ')}`)
  }

  const passwordHash = hashPassword(password)
  const normalizedEmail = email.trim().toLowerCase()

  const existing = await UserModel.findOne({ email: normalizedEmail })
  if (existing) {
    existing.name = name.trim()
    existing.role = role
    existing.brandIds = brandIds
    existing.passwordHash = passwordHash
    existing.status = 'Active'
    existing.failedLoginAttempts = 0
    existing.lockedUntil = null
    await existing.save()
    return { action: 'updated', user: existing.toSafeJSON() }
  }

  const created = await UserModel.create({
    email: normalizedEmail,
    name: name.trim(),
    role,
    brandIds,
    passwordHash,
    status: 'Active'
  })

  return { action: 'created', user: created.toSafeJSON() }
}

async function runCli() {
  dotenv.config()
  const args = parseArgs(process.argv.slice(2))

  if (!args.email || !args.name || !args.role) {
    console.error('Usage: node scripts/provisionUser.js --email <email> --name "<name>" --role "<role>" [--brands <id1,id2> | --all-brands]')
    process.exit(1)
  }

  let password = process.env.PROVISION_USER_PASSWORD
  if (!password) {
    password = await promptPassword('Enter password (>=10 chars, upper+lower+number): ')
  }

  await connectDB()

  let brandIds = []
  if (args.allBrands) {
    const profiles = await BrandProfile.find().select('_id')
    brandIds = profiles.map((p) => p._id)
  } else if (args.brands) {
    brandIds = args.brands
      .split(',')
      .map((s) => s.trim())
      .filter((id) => mongoose.isValidObjectId(id))
  }

  const result = await provisionAccount({
    email: args.email,
    name: args.name,
    role: args.role,
    password,
    brandIds
  })

  console.log(`[Provisioning] User ${result.action}:`, result.user)
  await mongoose.disconnect()
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  runCli().catch(async (err) => {
    console.error('[Provisioning Error]', err.message)
    await mongoose.disconnect().catch(() => {})
    process.exit(1)
  })
}
