// From Medusa's "Testing Tools" chapter: each test file boots the application
// afresh, so the ORM's entity metadata from the previous file is cleared.
const { MetadataStorage } = require('@medusajs/framework/mikro-orm/core')

MetadataStorage.clear()
