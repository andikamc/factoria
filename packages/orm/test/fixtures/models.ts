import { Model, col } from '../../src/index.ts'

export class User extends Model.define('users', {
  id: col.increments(),
  name: col.string(80),
  email: col.string().unique(),
  isAdmin: col.boolean().default(false),
  active: col.boolean().default(true),
  createdAt: col.timestamp().autoCreate(),
  updatedAt: col.timestamp().autoUpdate(),
}) {
  posts = this.hasMany(() => Post)
  profile = this.hasOne(() => Profile)
  roles = this.belongsToMany(() => Role)

  static active = this.scope((query) => query.where('active', true))
}

export class Profile extends Model.define('profiles', {
  id: col.increments(),
  userId: col.integer().references('users'),
  bio: col.text().nullable(),
}) {
  user = this.belongsTo(() => User)
}

export class Post extends Model.define('posts', {
  id: col.uuid().primary(),
  userId: col.integer().references('users', 'id', 'cascade'),
  title: col.string(120),
  publishedOn: col.date().nullable(),
}) {
  author = this.belongsTo(() => User, { foreignKey: 'userId' })
  comments = this.hasMany(() => Comment)
}

export class Comment extends Model.define('comments', {
  id: col.increments(),
  postId: col.uuid().references('posts', 'id', 'cascade'),
  body: col.text(),
}) {
  post = this.belongsTo(() => Post)
}

export class Role extends Model.define('roles', {
  id: col.increments(),
  name: col.string(40).unique(),
}) {
  users = this.belongsToMany(() => User)
}

export const MODELS = [User, Profile, Post, Comment, Role] as const
