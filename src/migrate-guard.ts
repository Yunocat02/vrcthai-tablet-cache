import {guardStore} from './guard.ts'

// Maintenance only. Prepare the new empty commit locally without moving any ref.
const [branch,header]=process.argv.slice(2)
console.log(guardStore().prepareMigration(branch,header))
