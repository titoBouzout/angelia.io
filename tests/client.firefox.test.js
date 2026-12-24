import { firefox } from 'playwright'

import { clientTests } from './client.suite.js'

clientTests(firefox)
