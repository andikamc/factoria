// Always throws, so a test can check that the job fails with this message.
export default function run() {
  throw new Error('sandbox broke on purpose')
}
