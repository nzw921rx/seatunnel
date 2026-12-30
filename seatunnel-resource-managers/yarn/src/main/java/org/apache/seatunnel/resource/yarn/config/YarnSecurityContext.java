/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

package org.apache.seatunnel.resource.yarn.config;

import org.apache.seatunnel.api.configuration.ReadonlyConfig;
import org.apache.seatunnel.resource.yarn.exception.YarnClientException;

import org.apache.hadoop.conf.Configuration;
import org.apache.hadoop.security.SecurityUtil;
import org.apache.hadoop.security.UserGroupInformation;

import java.io.IOException;
import java.lang.reflect.UndeclaredThrowableException;
import java.security.PrivilegedExceptionAction;

/** Runs YARN client operations under the same simple-authentication Hadoop identity. */
public final class YarnSecurityContext {
    private final String simpleUserName;
    private UserGroupInformation identity;

    public YarnSecurityContext(Configuration configuration, ReadonlyConfig options) {
        requireSimpleAuthentication(configuration);
        if (options.getSourceMap().keySet().stream()
                .anyMatch(key -> key.startsWith("yarn.kerberos."))) {
            throw new IllegalArgumentException(
                    "YARN Application Mode does not support yarn.kerberos.* options");
        }
        simpleUserName = options.get(YarnOptions.HADOOP_USER_NAME);
    }

    /** Reject secure deployments before contacting the RM or writing staging files. */
    static void requireSimpleAuthentication(Configuration configuration) {
        if (SecurityUtil.getAuthenticationMethod(configuration)
                != UserGroupInformation.AuthenticationMethod.SIMPLE) {
            throw new IllegalArgumentException(
                    "YARN Application Mode only supports hadoop.security.authentication=simple");
        }
    }

    /**
     * Runs each descriptor operation under the same Hadoop identity. Simple mode uses the current
     * Hadoop user or the explicitly selected user.
     *
     * @param action operation to run under the submission identity
     * @param <T> result type of the operation
     * @return the result of the action
     * @throws Exception if establishing the identity or executing the action fails
     */
    public <T> T run(PrivilegedExceptionAction<T> action) throws Exception {
        try {
            return submitter().doAs(action);
        } catch (IOException failure) {
            throw new YarnClientException(
                    "Could not run YARN operation as the Hadoop submitter", failure);
        } catch (UndeclaredThrowableException wrapped) {
            // UGI wraps checked application exceptions other than IOException and
            // InterruptedException.
            if (wrapped.getUndeclaredThrowable() instanceof Exception) {
                throw (Exception) wrapped.getUndeclaredThrowable();
            }
            throw wrapped;
        }
    }

    // Resolve lazily so the first call can supply its own doAs identity.
    private synchronized UserGroupInformation submitter() {
        if (identity == null) {
            identity = simpleUser(simpleUserName);
        }
        return identity;
    }

    /** Preserves an existing doAs subject and its credentials when it already owns the request. */
    static UserGroupInformation simpleUser(String configuredName) {
        try {
            UserGroupInformation current = UserGroupInformation.getCurrentUser();
            if (configuredName == null) {
                return current;
            }
            String name = configuredName.trim();
            if (name.isEmpty()) {
                throw new IllegalArgumentException(
                        YarnOptions.HADOOP_USER_NAME.key() + " must not be empty");
            }
            if (name.equals(current.getShortUserName()) || name.equals(current.getUserName())) {
                return current;
            }
            return UserGroupInformation.createRemoteUser(name);
        } catch (IOException failure) {
            throw new YarnClientException("Could not resolve the current Hadoop user", failure);
        }
    }
}
