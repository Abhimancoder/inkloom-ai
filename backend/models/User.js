import mongoose from 'mongoose'
import { ALL_ROLES, ROLES } from '../constants/roles.js'

const UserSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: [true, 'User email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address']
    },
    name: {
      type: String,
      required: [true, 'Display name is required'],
      trim: true,
      minlength: 2,
      maxlength: 120
    },
    passwordHash: {
      type: String,
      required: true,
      select: false
    },
    role: {
      type: String,
      enum: ALL_ROLES,
      default: ROLES.CONTENT_AUTHOR,
      required: true
    },
    brandIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'BrandProfile'
      }
    ],
    status: {
      type: String,
      enum: ['Active', 'Disabled'],
      default: 'Active'
    },
    tokenVersion: {
      type: Number,
      default: 0
    },
    refreshTokenHash: {
      type: String,
      default: null,
      select: false
    },
    failedLoginAttempts: {
      type: Number,
      default: 0
    },
    lockedUntil: {
      type: Date,
      default: null
    },
    lastLoginAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true
  }
)

UserSchema.index({ refreshTokenHash: 1 }, { sparse: true })

UserSchema.methods.toSafeJSON = function toSafeJSON() {
  return {
    id: String(this._id),
    email: this.email,
    name: this.name,
    role: this.role,
    brandIds: Array.isArray(this.brandIds) ? this.brandIds.map((b) => String(b)) : [],
    status: this.status,
    lastLoginAt: this.lastLoginAt
  }
}

export const User = mongoose.model('User', UserSchema)
