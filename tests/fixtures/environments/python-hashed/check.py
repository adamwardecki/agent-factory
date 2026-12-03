# The fixture's whole test suite: it needs the hashed wheel installed, says which check ran and where, and fails on request.
import os
import sys

import localdep

step = sys.argv[1]
if localdep.VALUE != 42:
    sys.exit('localdep is not the package the requirements pin')
with open('.sequence', 'a') as f:
    f.write('check:%s@%s\n' % (step, os.path.basename(os.getcwd())))
if step == 'fail':
    sys.exit(3)
