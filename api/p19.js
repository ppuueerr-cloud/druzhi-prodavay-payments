'use strict';
const {RUSSIAN_TRUSTED_CERTS}=require('../lib/certs');
const {createHandler}=require('../lib/course19.cjs');
module.exports=createHandler(process.env,RUSSIAN_TRUSTED_CERTS);
